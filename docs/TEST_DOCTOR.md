# Test doctor: catch flaky and unsafe tests before they run

Recorded tests pick up bad habits: a fixed 3-second wait added "just to make it pass", a CSS path that breaks on the next redesign, a password typed in plain text, a test that clicks through a flow but never checks anything. Each one costs a red build later. The test doctor reads a saved test (no browser needed) and points them out, with a one-click fix where the fix is mechanical.

![The doctor tab with a fixed wait and its fix](screenshots/test-doctor.png)

## Checks

| Rule | Severity | What it finds | Automatic fix |
|---|---|---|---|
| `plaintext-secret` | error | A password field filled with a value stored in the test | Moves it to a secret (`TEST_PASSWORD`…); the studio keeps it in the test's vault, CI reads the environment variable |
| `secret-in-url` | error | `token=`, `api_key=`, `session=`… in a URL | Replaces the value with `${api_key}` and drops it from the test |
| `fixed-wait` | warning | A "wait N ms" step | Waits for the next step's element to be visible (or for the network to go quiet) |
| `fragile-locator` | warning | Primary locator is a CSS path, XPath, a position (`nth`) or a generated id | Promotes the best recorded role / label / test id fallback |
| `ambiguous-locator` | warning | The locator matched several elements when recorded | Uses the first recorded locator that matched exactly one |
| `no-assertion` | warning | The test never checks anything | (needs a person: add a check) |
| `hardcoded-unique-data` | warning | A fixed email typed into a sign-up / create flow | Swap it for `${fake.email}`, here and in later steps that check the same address |
| `ends-without-check` | info | The last step is an action, not a check | |
| `optional-step` | info | A real step marked optional, so its failure is ignored | |
| `long-timeout` | info | A step allowed to wait more than 30 s | |
| `disabled-steps` | info | Disabled steps left in the test | Deletes them |
| `long-test` | info | More than 40 steps | |

Across a workspace (CLI and `GET /api/lint`) it also finds:

- **duplicate-test**: tests with exactly the same steps.
- **duplicate-steps**: the same run of 4+ steps copied into several tests (usually sign-in), with where each copy starts. When that part of the app changes, every copy breaks.

**Health score**: 100 minus 25 per error, 8 per warning, 2 per note.

## In the studio

The **🩺** tab shows the open test's score (it updates as you edit), every finding with why it matters, and **Fix** / **Fix all**. Fixes are saved like any edit and show in the activity trail as `via: doctor`. Viewers see the findings but cannot fix.

## In CI

```bash
npx healwright lint healwright-tests                 # exit 1 on errors
npx healwright lint healwright-tests --max-warnings 0  # also fail on warnings
npx healwright lint healwright-tests --fix           # rewrite single-test JSON files
npx healwright lint healwright-tests --format json   # for other tools
```

`--fix` never prints a moved password; it tells you which environment variables to set. Test sources are the same as `healwright run` (files, `--data-dir`, `--server`).

## API

| Method | Path | Role | |
|---|---|---|---|
| GET | `/api/tests/:id/lint` | viewer | `{ score, findings }` |
| POST | `/api/tests/:id/lint/fix` | editor | body `{ ids?: string[] }` (all fixable when omitted); returns the saved test, the fixes applied and the secret names created |
| GET | `/api/lint?workspaceId=` | viewer | score per test (worst first) and the workspace-level findings |
