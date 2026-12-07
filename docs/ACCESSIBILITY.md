# Accessibility checks (WCAG 2.2 AA)

healwright can check every page a test reaches against WCAG while it replays. Your functional tests become accessibility tests too, with no extra scripts, and they cover the pages behind sign-in, forms and multi-step flows that a crawler never reaches.

![Accessibility results of a run](screenshots/a11y-results.png)

## What gets checked

| Check | How | WCAG |
|---|---|---|
| Page rules | [axe-core](https://github.com/dequelabs/axe-core) 4.x, bundled (no CDN), on each page state the test reaches, inside iframes too | 70 rules mapped to 1.1.1, 1.3.1, 1.4.3, 2.4.2, 2.5.8, 3.1.1, 4.1.2 and others |
| Keyboard operability of what the test touches | healwright's own check: every element the test clicks, checks, selects or types into must be a native control, a link, a label, or have `tabindex`. A `<div onclick>` the test clicks fails. A page scanner cannot know which elements matter; a replay does. | 2.1.1 Keyboard |
| Dragging alternative | A test that drags is flagged for a person to confirm a click-only alternative exists | 2.5.7 Dragging Movements (new in 2.2) |

Findings are grouped by rule. The same element seen on several steps counts once; the same broken button on two pages counts twice. Each element records the page and the step after which it was first seen, so the Results panel can show **♿ n** next to the step that introduced it.

### The knowledge base

`src/a11y/standards.ts` lists all 55 WCAG 2.2 Level A and AA success criteria with a plain summary, who is affected, how to fix the usual failures, whether automation covers it (`auto`, `partial`, `manual`) and what a person should check by hand. Reports use it to explain every violation without an AI model, and the studio shows the manual checklist next to the results, because **automated checks find roughly a third of WCAG issues**. Keyboard-only use, screen reader output, zoom/reflow and focus order still need a person.

## In the studio

Run settings → **Accessibility (WCAG 2.2 AA)**:

- **check each page**: one scan per distinct URL (default when on; cheap).
- **check after every step**: also catches dialogs, menus and validation messages that do not change the URL.
- **Fail the run on**: nothing (report only), or critical / serious / moderate / minor *or worse*.

The Results panel lists each rule with its impact, WCAG criteria, who it blocks, the fix, and the failing elements (HTML snippet, CSS path, page, step). Filter by impact. With AI configured, **Explain and suggest a fix (AI)** asks Claude about that one violation: a plain explanation for this markup, fix steps, a corrected HTML snippet, and a note when it might be a false positive. The answer is saved on the run, so asking again costs nothing.

## In CI

```bash
npx healwright run healwright-tests --a11y                          # report only
npx healwright run healwright-tests --a11y --a11y-fail-on serious   # fail tests with serious or critical issues
```

| Flag | Meaning |
|---|---|
| `--a11y` | Turn checks on (or `HEALWRIGHT_A11Y=1`) |
| `--a11y-mode pages\|every-step` | As in the studio |
| `--a11y-standard wcag22aa\|wcag21aa\|wcag2aa\|wcag2a` | Conformance target (default `wcag22aa`) |
| `--a11y-fail-on <impact>` | Fail a test with violations at or above the impact (or `HEALWRIGHT_A11Y_FAIL_ON`). A test that fails only on this gate is not retried, since the markup will not change |
| `--a11y-ignore <rules>` | Comma-separated rule ids to skip, e.g. a contrast issue the team accepted |
| `--a11y-best-practices` | Also run axe best-practice rules (not WCAG requirements) |
| `--a11y-explain <n>` | AI advice for the top *n* violations per test, in results.json and the HTML report |

Where results appear:

- **results.json**: `tests[].accessibility` (the full report per test), `accessibility` (suite roll-up by rule) and `options.accessibility`.
- **HTML report**: an accessibility tile, a suite table by rule, and per test the rules, WCAG criteria, failing elements and any AI advice.
- **JUnit**: `a11yViolations` and `a11yRules` properties per test; gate failures are normal `<failure>`s.
- **GitHub Actions**: a warning annotation per test with violations, a table in the job summary, and an `a11y-violations` step output. The Action has `accessibility`, `a11y-fail-on` and `a11y-standard` inputs.

```yaml
- uses: abhishekbhardwajab/healwright@main
  with:
    tests: healwright-tests
    base-url: http://localhost:3000
    accessibility: pages
    a11y-fail-on: critical
```

## On the dashboard

Uploaded CI runs and studio runs keep a compact summary (rule ids, impacts, counts; never HTML). The dashboard's **Accessibility** card shows failing elements now (each test's latest scan, so re-runs are not double-counted), the change over the period, a trend by day, the top rules, the tests with the most issues, and a breakdown by WCAG success criterion.

![Accessibility on the dashboard](screenshots/a11y-dashboard.png)

## Safety

- axe-core is loaded from `node_modules` and injected with `evaluate`, so it works on pages with a strict Content-Security-Policy and never fetches code from the internet.
- HTML snippets are clipped to 400 characters and passed through the run's secret vault: recorded passwords and `TEST_*` secrets are masked.
- Uploaded summaries are validated field by field (unknown impacts, bad WCAG ids and huge counts are dropped or clamped).
- The AI never changes a verdict. Failing HTML is untrusted, so it is escaped into the prompt and the model is told to ignore instructions inside it. The explain endpoint needs the editor role and is rate limited like other AI calls.
- Request options are sanitised: an unknown `failOn` is ignored rather than read as "fail on anything".

## Limits

- Automated checks cannot judge alt-text quality, reading order, focus visibility while tabbing, captions, or whether error messages make sense. Use the manual checklist.
- `pages` mode scans a URL once per run; use `every-step` for single-page apps whose views do not change the URL.
- Scans add roughly 100–500 ms per page.
