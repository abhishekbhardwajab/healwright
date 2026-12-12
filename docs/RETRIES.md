# Retries, flaky tests and quarantine

A failed test can be run again. healwright decides **whether** a re-run is worth
it, **reports** a pass on a re-run as flaky (never as a plain pass), and lets a
team **quarantine** a test that keeps flaking so it stops blocking builds while
it is being fixed.

There are two levels of retry:

| Level | What it does | Studio | CLI / CI |
| --- | --- | --- | --- |
| Step | Tries one failing step again inside the same run (locator fallbacks and self-healing run inside each try) | Run settings → *Retries per step* (default 1) | `--step-retries <n>` (default 1), Action input `step-retries` |
| Whole test | Runs the whole test again from a fresh browser, with fresh generated data | Run settings → *Re-run failed test* (default 0) | `--retries <n>` (default 0, max 5), Action input `retries` |

## How this fits with exception handling

[Exception handling](EXCEPTIONS.md) works on single steps, inside one attempt: step, group, test, run and workspace rules, then the built-in handlers, then the default level, which is the step retry above (`--step-retries`). A whole-test re-run is the level above all of that. It only starts when an attempt still failed after the exception chain had its turn, and it respects what the chain found:

- a **setup problem** (`config`: missing secret, upload file or setting) is never re-run;
- a failure that one of **your rules** decided with `"action": "fail"` is never re-run (built-in "fail at once" handlers, such as a crashed browser, do not block a re-run in a fresh browser);
- a step a rule **continued** past does not count as the failure.

## Which failures get a re-run

Each failed attempt is triaged first (see [TRIAGE.md](TRIAGE.md)). With the
default `--retry-on transient`, only failures a re-run can plausibly fix are
re-run:

| Re-run | Not re-run (fails at once) |
| --- | --- |
| Environment problems: host down, 502/503/504, connection refused or reset, signed out | Product bugs: a 500 from the app, a JavaScript error on the page |
| Too slow: step or test timeouts | Failed checks: wrong text, URL or value |
| Element not found (a slow page looks the same as a changed one) | Visual snapshot changes |
| Unknown failures | Test data clashes (409, "already exists") |
| | A failure on the accessibility gate alone (the markup will not change) |

When a re-run is declined, the reason is in the console line, the HTML report,
the JUnit `retry` property and the run log, for example *Not retried: looks like
a product bug (Server error 500 on POST /api/orders). A re-run would not change
it.* Use `--retry-on any` (studio: *Re-run which failures → every failure*) for
the old behaviour of re-running everything.

`--retry-delay <sec>` waits before a re-run and doubles on each further attempt
(5 s, 10 s, 20 s…, capped at 60 s). It helps when an environment is restarting.

Every attempt gets its own data seed, derived from the run's seed, so a re-run
does not clash with records the failed attempt created. A re-run never rewrites a
visual baseline.

## How a retried test is reported

| Where | What you see |
| --- | --- |
| Console | `FLAKY` with `2 attempts`, or `FAIL` plus the reason it was not re-run |
| JUnit | Flaky tests pass, with `flaky=true`, `attempts=N` and the earlier failure in `<system-err>` |
| HTML report / PR summary | A flaky badge, the attempt count and the triage of the first failure |
| GitHub annotations | A warning for each flaky test |
| `results.json` | `outcome: "flaky"`, every attempt under `attempts[]`, `retryNote` when a re-run was declined |
| Dashboard | Retry passes raise a test's flakiness score; studio runs with retries count too |
| `--last-failed` | Picks up failed **and** flaky tests from a previous `results.json` |

The build fails on flaky tests only with `--fail-on-flaky`.

In the studio, the results panel follows the new attempt as it starts, shows
*Attempt 2*, and says when a pass came after a failed attempt. Only the deciding
attempt is recorded in run history, as `flaky` (or `failed`), with the number of
attempts. Stop cancels any re-run still to come. Replays inside a recording
session never re-run.

## Quarantine

A quarantined test still runs and is still reported, but:

- its failure does not fail the CI build (exit code 0, JUnit `<skipped>` with the failure in the message, a warning instead of an error annotation);
- it sends no failure or flaky alerts to Slack, Teams, Jira or webhooks;
- the dashboard lists it under *Quarantined tests* and marks it in the flaky ranking.

Quarantine a test:

- **Dashboard**: *Quarantine* next to a test in the flaky ranking (editors). *Release* takes it out.
- **Tests page**: the ⋯ menu of a row.
- **CLI**, for exported test files: `healwright quarantine add healwright-tests/checkout.json --reason "QA-123 flaky search"`, `healwright quarantine remove …`, `healwright quarantine list healwright-tests`.
- **API**: `POST /api/tests/:id/quarantine` `{ "reason": "…" }` and `DELETE /api/tests/:id/quarantine` (editor). Both are in the activity trail.

The marker is saved on the test (`quarantine: { reason, by, at }`), so it travels
with an exported JSON file and is honoured by `healwright run` from files, a data
folder or a running studio.

`--quarantine run` (default) runs quarantined tests without letting them fail the
build, `--quarantine skip` leaves them out, and `--quarantine off` counts them like
any other test (useful in a nightly job that checks whether they are fixed).
Action input: `quarantine`.

## Settings at a glance

| CLI | Action input | Environment | Default |
| --- | --- | --- | --- |
| `--retries <n>` | `retries` | `HEALWRIGHT_RETRIES` | 0 |
| `--retry-on transient\|any` | `retry-on` | `HEALWRIGHT_RETRY_ON` | transient |
| `--retry-delay <sec>` | `retry-delay` | | 0 |
| `--step-retries <n>` | `step-retries` | | 1 |
| `--quarantine run\|skip\|off` | `quarantine` | `HEALWRIGHT_QUARANTINE` | run |
| `--fail-on-flaky` | `fail-on-flaky` | | off |
