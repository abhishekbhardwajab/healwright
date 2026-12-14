# Bug reports from failed runs

Writing up a failure is one of the most repeated chores in QA: copy the steps, describe what should have happened, take a screenshot, open the console for errors, check whether it ever passed. healwright already has all of that from the run, so it writes the report for you.

## In the studio

- After a failed run, **🐞 Write bug report** on the Results tab opens the report for that run.
- Or open **🐞 Bug reports** in the sidebar: every failed run of the last 30 days, from the studio and uploaded CI results.

Each report has:

| Section | Where it comes from |
|---|---|
| **Title** | The test name and what failed, e.g. *Checkout: h1 does not read “Order placed”*. Editable before you copy or file. |
| **Environment** | Page URL, environment profile (if any), browser, window size, CI branch / commit / run link, time, workspace, and a link back to the run (with `PUBLIC_URL`). |
| **Steps to reproduce** | The test's steps up to the failing one, in plain words. Skipped and disabled steps are left out; passwords stay masked. |
| **Expected / Actual** | From the failing step: an assertion becomes "the heading should read “Order placed”"; Playwright errors become "It was “Sign in”", "The button “Pay” could not be found on the page", "The page did not load: …". |
| **Evidence** | The screenshot at the failure, browser console errors, uncaught page errors and failed network requests seen during the run. |
| **History** | When the test last passed (and on which commit / environment), how often it failed recently and at the same step, and a warning when it also passed on a retry (maybe flaky) or needed healed locators. |

Then **Copy as Markdown** (GitHub, GitLab, Azure DevOps, Linear, or Jira's Markdown paste), **Download .md**, or **File in <Jira integration>**: the issue is created with Jira wiki formatting through a Jira integration set up under 🔔 Alerts (editors can file). Alerts for that test then comment on the issue instead of opening a new one. Screenshots are linked (with `PUBLIC_URL`), not attached.

To file bugs the way your team writes them (title pattern, sections, priority, severity, labels, components), learn the team's style first: see [DEFECT_STYLE.md](DEFECT_STYLE.md).

## In CI

`healwright run` writes `bugs/<test>.md` in the report folder for every failed test, with the screenshot linked relative to the report. Keep the report folder as a build artifact and the reports are one click away from the failed job.

## API

| | |
|---|---|
| `GET /api/workspaces/:id/bugs` | Failed runs of the last 30 days (viewer) |
| `GET /api/runs/:runId/bug-report` | `{ report, markdown, jira }` for a studio execution id or a history run id (viewer) |
| `POST /api/runs/:runId/bug-report/jira` | `{ integrationId, title? }` files it (editor); returns `{ key, url }` |
