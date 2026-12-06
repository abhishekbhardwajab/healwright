# Shared steps, saved sign-in and clean-up steps

Three everyday problems with recorded tests, and what healwright does about them:

| Problem | Fix |
|---|---|
| Every test records its own sign-in. When the sign-in page changes, 40 tests break and each needs the same fix. | **Shared steps**: record "Log in" once, use it in every test. Fix it once. |
| Every test signs in again, so a suite spends most of its time on the sign-in page. | **Reuse sign-in**: the first test signs in, the others start signed in. |
| A test fails half-way and leaves its order, user or setting behind, which breaks the next run. | **Always run** steps: clean-up that runs even after a failure. |

## Shared steps

Shared steps are a test marked as shared (`kind: "flow"`). Another test runs them in place with a **🧩 Run shared steps** step.

**Make them** on the **🧩 Shared steps** page: pick a test, the steps that sign in (say 1 to 4), a name ("Log in") and press **Make shared steps**. The steps move into the new shared steps, and the test now has one step that uses them. Or record a test on its own and mark it shared.

**Use them**: open a test, go to **🧩 Shared steps** and press **Add to "…"**. If the shared steps type `${user}` (any `${name}` placeholder), you can give a value for this test only; otherwise the shared steps' own variables are the defaults, and the test's variables or an environment can override them. Edit the step later to change the values.

**Results**: the run shows the shared-steps step with one line per inner step. A locator fixed during the run inside shared steps is offered as a fix **to the shared steps**, marked 🧩 in the review list: accepting it fixes every test that uses them.

**Rules**
- Shared steps are looked up fresh for every run, from the same workspace only.
- Shared steps may use other shared steps, up to 4 deep; a loop is an error.
- Shared steps in use cannot be deleted or un-shared; the page lists the tests that use them.
- **Export JSON** includes the shared steps a test uses (in the step's `steps`), so an exported test runs on its own. **Export code** writes them out inline, with the shared steps' name in each step comment.
- In CI, put the shared steps' JSON files next to the tests (`healwright export` does). `healwright run` loads them, runs them inside the tests that use them, and never runs them on their own.

## Reuse sign-in

Tick **Reuse sign-in** on shared steps that sign in. After they pass, healwright keeps the browser's cookies, local storage and session storage, plus the page they ended on. A later run whose **first step** is the same shared steps, with the same values and variables, starts from that state: the shared steps show *reused sign-in* and their inner steps are skipped.

- Kept in memory only (never on disk), per studio, or per `healwright run`; for 15 minutes by default (5 min to 4 h on the page).
- A run that started from a saved sign-in and then failed drops it, so the next run signs in for real.
- **Forget saved sign-ins** on the page clears them (after a password change, or to test the sign-in itself).
- Runs from a step ("Run from here") and live replays always run the shared steps.

## Always-run (clean-up) steps

Edit a step and tick **Always run, even after a failure (clean-up)**. After a failing step, the steps after it are skipped as before, except steps marked *always run*. Use it to delete what the test created, sign out, or reset a setting. Inside shared steps it works the same way. In exported code, clean-up steps go in a `finally` block.

## API

| | |
|---|---|
| `GET /api/workspaces/:id/flows` | Shared steps with their placeholders, "reuse sign-in", and the tests using them (viewer) |
| `PATCH /api/tests/:id/flow` | `{ shared?, reuseSession?, sessionTtlMinutes? }` (editor) |
| `POST /api/tests/:id/extract-flow` | `{ from, to, name, reuseSession? }`, 0-based step range: new shared steps plus a step using them |
| `DELETE /api/workspaces/:id/flows/sessions` | Forget the workspace's saved sign-ins |

Step model: `{ type: "useFlow", flowId, flowName, params? }`; any step can have `always: true`.
