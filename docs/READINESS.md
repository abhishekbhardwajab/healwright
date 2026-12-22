# Release readiness: definition of done, sign-offs and audit trail

The **🚦 Release readiness** page answers "can we ship this?" for people who
don't read test reports: product owners, compliance, managers, support. Each
release has a scorecard measured from live results, named sign-offs, and a
tamper-evident record of who decided what, when, and on what evidence.

## Definition of done

Owners set the workspace's definition of done (**Definition of done** button,
or `PUT /api/workspaces/:id/readiness/template`); each new release gets a copy.
Criteria are **blocking** (must pass or be waived) or **advisory** (shown as
risks).

| Metric | Measures | Pass mark |
|---|---|---|
| `testPassRate` | share of studio + CI test runs that passed (flaky counts as passed, quarantined runs left out) | at least |
| `failingTests` | tests whose latest run failed | at most |
| `flakyTests` | tests that both passed and failed | at most |
| `quarantinedTests` | tests whose failures are ignored right now | at most |
| `a11yBlocking` | critical + serious WCAG issues on each test's latest scan | at most |
| `visualChanges` | screenshot checks over their limit, not passed as noise or approved | at most |
| `scriptPassRate` | latest run of each script suite (lowest counts) | at least |
| `agentPassRate` | latest run of each AI agent suite (lowest counts) | at least |
| `agentScore` | judged score (`scoreKind`: grounded, safe, semantic…) on the latest agent runs | at least |
| `agentGatesMissed` | agent suites whose latest run missed a gate | at most |
| `monitorSuccess` / `monitorP95Ms` | latest synthetic monitor runs | at least / at most |
| `manual` | a person confirms it, with a note and an https evidence link | |

Options per criterion: `days` (window, default 14), `environment` (only runs
there; a release's environment is applied to criteria without one),
`suiteId`, `monitorId`, `scoreKind`, `owner` (who should confirm a manual one).
Ratios are 0-1 (`0.95` = 95%).

Every result says what was measured and from what ("97.9% (needs ≥ 95%) ·
47 of 48 runs passed — 48 runs of 6 tests, 2026-12-07 to 2026-12-21").
A criterion with no data is "No data", which blocks if the criterion is
blocking: no evidence is not a pass.

The verdict: **Ready** (everything met), **Ready with risks** (advisory
criteria unmet, or something waived), **Not ready** (a blocking criterion
unmet, without data, or waiting for confirmation).

## Sign-offs

Each release lists sign-offs by role (default: QA lead, Product owner). A
sign-off can name people: they may sign even as viewers, so a compliance
officer needs no edit rights. Unnamed sign-offs can be given by any editor.

- **Approve** a ready release; approving a **not ready** one needs an explicit
  "I accept the risk" and a reason, and is recorded as a risk acceptance.
- **Reject** needs a reason. A later decision by the same sign-off replaces it.
- When every sign-off approves, the release is **approved** and its scorecard
  is **frozen**. The page keeps showing the live result next to it, so
  approvers see drift ("since then: Not ready, 1 test failing").
- Owners can **waive** a criterion (reason required), **change criteria**
  (clears all sign-offs), **reopen** (clears sign-offs), **cancel**, and mark an
  approved release **released**.

## Audit trail

Every change to the definition of done and every release event (created,
changed, waived, confirmed, approved, rejected, released…) is written as a
sentence anyone can read, with structured details, to the workspace's audit
trail. Entries are **hash-chained**: each stores the previous entry's hash and
a SHA-256 over its own content, so editing, deleting or reordering a past
entry is detected.

- **Verify** on the page, or `GET /api/workspaces/:id/audit/verify` (`ok`,
  `brokenAt`, and the newest `head` hash: note it down or publish it to pin the trail).
- **Export**: `GET /api/workspaces/:id/audit?format=csv|jsonl` (CSV cells that
  would run as spreadsheet formulas are escaped).
- **Evidence pack** per release: `GET /api/workspaces/:id/releases/:rid/evidence`:
  the release, its live and frozen scorecards, its audit entries and the chain check, in one file.

Check an export yourself: for each entry, `hash` = sha256 of the JSON of
`{workspaceId, seq, at, actorId, actorName, action, targetType, targetId,
summary, details, prevHash}` with keys sorted at every level and undefined
fields left out; `prevHash` = the previous entry's `hash` (`""` for the first).

What it does not do: someone with write access to the data file could rewrite
the whole chain consistently. To guard against that, keep the `head` hash
somewhere they can't change (a ticket, an email) or ship the JSONL export to
write-once storage on a schedule. Deleting a workspace deletes its trail:
export it first.

## Who can do what

| | viewer | named in a sign-off | editor | owner |
|---|---|---|---|---|
| See releases, scorecards, audit, evidence | ✓ | ✓ | ✓ | ✓ |
| Confirm a manual criterion | | ✓ | ✓ | ✓ |
| Sign off | | their sign-off | unnamed sign-offs | unnamed sign-offs |
| Open a release | | | ✓ | ✓ |
| Waive, change criteria, reopen, cancel, mark released, edit the definition of done | | | | ✓ |
