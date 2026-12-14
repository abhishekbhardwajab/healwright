# Team defect style

Every QA team files bugs its own way: a `[Component]` tag in the title, a fixed set of headings, numbered steps, a severity field, the screenshot always attached, `High` for anything that blocks checkout. A tool that files bugs in a different shape creates clean-up work and gets ignored.

**✍️ Defect style** (sidebar, under Workspace) learns how your team writes and files defects, and from then on the bugs healwright writes from failed runs follow that style. Each one is shown for review before it is filed, and what the reviewer changes is learned too.

![What healwright learned from the team's defects](screenshots/defect-style.png)

## 1. Learn the style

Workspace owners can learn from either source, or both:

- **Jira.** Pick a Jira integration (set one up under 🔔 Alerts with a bot account that can read and create issues). healwright reads the newest 100 defects of the project (`project = "KEY" AND issuetype in (Bug, Defect) ORDER BY created DESC`), or the ones your own JQL picks, up to 300. Jira Cloud uses the enhanced search (`/rest/api/2/search/jql`, paged by token); Jira Data Center / Server uses `/rest/api/2/search` with a personal access token. If the project has a custom field named like *Severity*, it is found and read too.
- **Pasted examples.** Paste a few defects (first line is the title, blocks separated by a line of `---`). Lines like `Priority: High`, `Labels: ui, checkout` or `Components: Checkout` are read as fields. Handy before a Jira integration exists, or for teams on another tracker.

What is learned, from each issue's structure:

| | How |
|---|---|
| **Title pattern** | A fixed tag (`[QA]`), a component tag (`[Checkout]`), an area separator (`Checkout - …`, `Checkout: …`), casing, full stop, typical length. Shown as e.g. `[{component}] {area} - {problem}`. |
| **Sections** | The headings the team uses, in their usual order, with how often each appears (`h3. Steps to Reproduce`, `*Expected:*`, `## Actual result`, `Workaround:` …), mapped to what they are for (steps, expected, actual, environment, logs, impact…). |
| **Formatting** | Jira wiki or Markdown, the heading format, numbered vs bulleted steps, whether the team fills Jira's *Environment* field instead of an environment section. |
| **Fields** | Issue type; priority and severity, overall and **per kind of problem** (missing element, failed check, server error, page did not load, timeout, script error, visual, accessibility); labels the team always adds; components and whether one is always set. |
| **Attachments** | How often the team attaches screenshots, videos, logs or HAR files. |
| **Conventions** | Plain-English rules. Some come from the rules above ("Titles use sentence case, no full stop"); with an AI model configured, Claude reads up to 25 of the issues and adds conventions the rules cannot see ("Steps start with the user role"). |

**What is stored.** For each issue healwright keeps its *shape*: title, headings, list style, field values, attachment kinds. Not the description text. The exception is two or three complete defects (descriptions clipped to 2,000 characters) kept as examples for the AI writer. Everything belongs to the workspace and is deleted with it, or with **Forget**.

## 2. Write a bug in the team's style

On **🐞 Bug reports**, pick a failed run and press **✍️ Write in our team's style**.

- **With AI** (Claude, when `ANTHROPIC_API_KEY` is set): the failure, the learned style, the team's example defects and the template's draft go to the model, which writes the title, the sections and the fields the way your team would. It can only choose priorities, severities, labels and components the team has used. Anything else is dropped, and the draft says so.
- **Without AI**, or when the model is not available: a template writer fills the team's sections in the team's order and format from the bug report, builds the title from the pattern, picks the component named in the test or page, and sets priority and severity from what the team usually gives that kind of problem.

![A draft in the team's style, ready to review](screenshots/defect-draft.png)

The draft opens for review: title, issue type, priority, severity, labels, components, the description in the team's markup, and an *Attach screenshot* box (ticked when the team usually attaches screenshots). The notes under it say why each choice was made, e.g. *Priority High: the team usually files missing element problems as High.* Edit anything, then **File in <Jira>** or **Copy**.

Filing creates the issue with all those fields, uploads the screenshot as an attachment, and links the test to the issue so later alerts comment on it rather than opening another.

## 3. It keeps learning

When a reviewer files or copies a draft, healwright compares it with what it wrote:

- a changed priority or severity becomes the team's choice for that kind of problem;
- added labels and components, renamed or added sections, and a reworded title all count;
- each reviewed draft counts three times as much as an old Jira issue, so a couple of corrections are enough to change the style;
- a draft filed without changes confirms the style with a small weight;
- the latest reviewed draft becomes one of the AI writer's examples.

**What reviewers corrected** on the Defect style page lists every change. Learning from Jira again replaces the old issues and keeps the corrections.

## Team settings

Owners can set rules that win over what was learned: a title pattern (tokens `{prefix}`, `{component}`, `{area}`, `{problem}`), a title prefix, default priority and severity, labels to always add or never add, default components, extra rules for the AI writer, whether to attach the screenshot, and whether automatic Jira alerts use the style.

## Automatic Jira alerts

When a workspace has a learned style, issues that Jira alerts file for real failures (see [INTEGRATIONS.md](INTEGRATIONS.md)) use it too: the team's title pattern, sections, priority, severity, labels and components, plus the `healwright` label so automated filings stay easy to find. There is no review step for alerts, so the template writer is used (never the AI writer) and the screenshot is linked, not attached. If Jira rejects one of the styled fields (say a priority that no longer exists), the issue is filed again without the optional fields rather than lost. Flaky-test alerts keep the plain format, because they are not product bugs. Turn this off under *Team settings*.

## Roles

| | |
|---|---|
| viewer | see the learned style |
| editor | write drafts, edit, file and copy them (their edits are learned) |
| owner | learn from Jira or pasted examples, team settings, forget |

## API

| | |
|---|---|
| `GET /api/workspaces/:id/defect-style` | The learned style, sources, team settings, recent corrections, Jira integrations (viewer) |
| `POST /api/workspaces/:id/defect-style/learn` | `{ integrationId?, jql?, limit?, examples?, useAi? }` (owner) |
| `PUT /api/workspaces/:id/defect-style/overrides` | Team settings (owner) |
| `DELETE /api/workspaces/:id/defect-style` | Forget the style (owner) |
| `POST /api/runs/:runId/defect-draft` | `{ useAi? }` writes a draft from a failed run (editor) |
| `GET /api/defect-drafts/:id` | A draft (viewer) |
| `POST /api/defect-drafts/:id/file` | `{ integrationId, summary, description, fields, attachScreenshot }` files the reviewed draft; returns `{ key, url, learned, notes }` (editor) |
| `POST /api/defect-drafts/:id/feedback` | Same body without `integrationId`: learn from a draft that was copied instead of filed (editor) |

## For developers

- `src/defects/learn.ts`: reading one issue (`fingerprint`), turning many into a style (`computeStyle`), pasted examples. Pure, rule-based.
- `src/defects/draft.ts`: the template writer, checking the AI writer's answer against the team's real values, and `correctionOf` for learning from reviews. Pure.
- `src/defects/jira.ts`: Jira Cloud and Data Center search, severity field lookup, filing with fields, attachments.
- `src/server/defects.ts`: routes. The AI port has two optional methods, `learnDefectStyle` and `draftDefect` (`src/ai/types.ts`); models without them get the rule-based learner and the template writer. Tests: `tests/defect-style.spec.ts` (fake Jira, fake AI).
- Storage: `DefectStyleStore` (`getDefectStyle`, `saveDefectStyle`, drafts). A database adapter keys both by tenant and workspace (`defect_styles`, `defect_drafts` in `docs/schema.sql`).

## Not done yet

- Learning from Jira comments and from defects the team closed as *Won't fix* or *Duplicate* (to stop drafting those).
- Duplicate detection: searching open defects for the same failure before filing.
- Azure DevOps, GitHub Issues, GitLab and Linear as sources and targets (pasted Markdown examples work for learning today).
- Styled bug files in CI (`healwright run` still writes the standard `bugs/<test>.md`).
- Jira Cloud fields that need Atlassian Document Format on REST v3 only (descriptions are sent as wiki text through REST v2, which both editions accept).
