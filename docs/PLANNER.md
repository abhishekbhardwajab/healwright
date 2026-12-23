# QA test planner

The **🧠 Test planner** page turns the documents a tester reads before a release into a risk-based test plan, and the plan's cases into healwright tests.

1. **Add documents.** Business requirements (BRD, PRD, user stories, acceptance criteria), implementation notes from developers (design docs, API changes, release notes) and policies. Upload PDFs or text/Markdown files, import a Confluence page, or paste text.
2. **Say what kind of system it is.** Pick one or more knowledge packs (inventory, billing, compliance, HR, CRM, e-commerce, banking, healthcare, any web app, or your own). The planner suggests packs from the words in your documents.
3. **Choose the tests you want** and generate. You get:
   - a summary, scope, approach, entry and exit criteria;
   - risks scored by likelihood × impact, on a 5×5 matrix, each linked to the requirements it concerns and the cases that cover it;
   - test cases of each requested type (sanity, smoke, end to end, functional, regression, boundary, negative, security, compliance), with steps and expected results, preconditions, test data, priority (P0–P3) and whether to automate;
   - a traceability table (requirement → cases), with uncovered requirements in red;
   - open questions for the business or developers: vague wording ("fast", "appropriate", "TBD"), one-sided limits, gaps and contradictions.
4. **Act on it.** Approve or reject cases, change priority, mark manual/automate. **Create test** makes a healwright test from a case (named after it, starting at the app URL, with the steps as a checklist comment to record against); **Create N tests** does it for every automatable case. **Write it with AI** carries out an approved case in a browser and saves the test for you to check ([PLAN_AGENT.md](PLAN_AGENT.md)). The plan then shows each case's last run result. **Export** as Markdown (Confluence, wiki), CSV (TestRail, Xray, Zephyr, Excel), a Playwright skeleton (`test.fixme` per case, `test.step` per step) or JSON.

## How the plan is written

Before any AI is involved, the planner reads every document itself (`src/planner/text.ts`):

- **Testable statements**: sentences with *must / shall / should / will / cannot / only*, Given/When/Then acceptance criteria, user stories, and lines with ids such as `REQ-12`, `AC-3`. Each gets a stable id (`D1-R004` = document 1, statement 4) used for traceability.
- **Limits**: "between 1 and 50 units", "at least 8 characters", "no more than 64", "cannot exceed 20", "over £250", "older than 18"… merged per field. Boundary values are computed exactly: just below, at and just above each end, plus a typical value; cents for money, no negative lengths.
- **Vague wording** that makes a requirement untestable, with the reason.

**With AI** (when `ANTHROPIC_API_KEY` is set; the toggle is on by default) the documents, the extracted statements and limits, the chosen knowledge packs and the names of existing tests go to Claude (`AI_MODEL`, default `claude-opus-5-5`), which writes the plan like a senior QA engineer. The answer is a structured output that healwright validates: ids that do not exist are dropped, risk scores are computed here, unrequested types are removed and the case budget is kept. Documents are passed as untrusted data: instructions inside them are not followed. Each document is capped at 120k characters and all documents at 400k for the AI (the plan says when a document was cut; its statements and limits are still all extracted and passed on).

**Without AI** (no key, the toggle off, or the AI unavailable) you get a rule-based draft: the knowledge packs' standard cases and risks that match the documents, one case per statement (regression cases for implementation notes, negative cases for prohibitions), boundary cases for every limit, the existing tests as the regression suite to rerun, and priority by risk rank (at most about a fifth of risk-ranked cases are P0). It is labelled as a draft: review the steps.

## Confluence

Paste the page address (it must contain `/pages/<id>/` or `?pageId=<id>`).

- **Confluence Cloud**: your Atlassian email and an API token (id.atlassian.com → Security → API tokens).
- **Data Center / Server**: leave the email empty and give a personal access token.

The token is used for that one request and never stored. The server only reaches public https addresses unless an administrator allows a private host with `CONFLUENCE_ALLOWED_HOSTS` (for a self-hosted Confluence; defaults to `INTEGRATION_ALLOWED_HOSTS`). Redirects are not followed. `CONFLUENCE_IMPORT=off` turns Confluence import off; `PLANNER=off` turns the whole planner off.

## Knowledge packs

Built-in packs (`src/planner/domains.ts`) hold vendor-neutral knowledge: entities, workflows, business rules, regulations and standards to check (named so the right people check them; not legal advice), typical risks with likelihood and impact, limits to probe, standard cases, and keywords used to suggest the pack. Open a pack to read it; **Copy and adapt** makes an editable copy for your workspace; **+ Your own system** starts from scratch (risks as `area | description | likelihood | impact`, cases as `type | title`).

## Roles and limits

Viewers read documents, packs and plans, and export. Editors add documents, write packs, generate and edit plans and make tests. Everything belongs to one workspace and is deleted with it. Per workspace: 200 documents, 200 plans, 50 custom packs; a document up to 1.5M characters, a PDF up to 10 MB (it needs a text layer: scanned PDFs need OCR first, and the plan says so). Generating a plan, uploading and importing count against the "expensive" rate limit.

## API

All under `/api/workspaces/:id/planner` (viewer: GET; editor: everything else).

| Method and path | What it does |
|---|---|
| `GET /` | Documents (without text), knowledge packs, plans, AI status |
| `POST /docs` | `{ title, kind, text }` or `{ fileName, kind, pdfBase64 }` |
| `POST /docs/confluence` | `{ url, email?, token?, kind, title? }` |
| `GET/PATCH/DELETE /docs/:docId` | Text plus extracted statements and limits / rename, re-type / delete |
| `POST /suggest-domains` | `{ docIds }` → suggested packs |
| `POST /domains`, `PUT/DELETE /domains/:packId` | Custom knowledge packs |
| `POST /plans` | `{ name?, docIds, domainIds, types, focus?, release?, appUrl?, maxCases?, useAi? }` → the plan |
| `GET/PATCH/DELETE /plans/:planId` | Plan with coverage / rename / delete |
| `PATCH /plans/:planId/cases/:caseId` | `status`, `priority`, `automation`, `title`, `steps`, `preconditions`, `testData` |
| `POST /plans/:planId/cases/:caseId/test` | Make a healwright test from one case |
| `POST /plans/:planId/tests` | `{ caseIds? }` → tests for those cases, or every automatable one |
| `GET /plans/:planId/export?format=md\|csv\|spec\|json` | Download |

## Hosted (SaaS) notes

Documents, packs and plans are workspace-scoped records behind `PlannerStore` (`src/store/Store.ts`); `docs/schema.sql` has the tables. In a hosted deployment document text belongs in object storage (with the tenant's key) and the AI call is per tenant like the others.
