# Bug-catching score

A test that passes may still check very little. `healwright bug-score` plants bugs in the data your pages receive and shows which ones your tests would let through.

```bash
npx healwright bug-score healwright-tests --base-url https://staging.example.com
```

```
[2/4] MISSED  Opens the cart: GET /api/cart/* returns a wrong items[].price. After step 1 the page
      showed "Red shoe $41.00" instead of "Red shoe $40.00". Add a check for "Red shoe $40.00".
```

The report (`healwright-bug-score/index.html`) lists the checks to add, a count per test, and what every test did with every bug. `bug-score.json` has the same as data, and in GitHub Actions the result is also in the job summary.

## How it works

1. Each test runs twice as it is. Tests that fail on their own are left out, with the reason. The JSON answers their pages receive show what can be broken.
2. Each test runs again, once per bug:

   | Bug | What the page receives |
   |---|---|
   | Server error | Status 500 instead of the answer. |
   | Empty list | A list without its items. |
   | Missing item | A list without its first item. |
   | Wrong value | A number, text, date or yes/no that is not the right one. Ids, tokens and links are left alone. |

3. The verdict:
   - **Caught**: the test failed, at a check or because it could not go on.
   - **Missed**: the page looked different, and the test still passed.
   - **Not counted**: nothing a person can read changed, or the page never used that answer.

The score is the share of visible bugs that at least one test caught.

The bugs exist only in the test browser. Your server is not changed by them, but the tests do everything they normally do, many times: a test that places an order places one per run (except when its request is the one that gets the server error). Use a test environment.

## Options

- `--max-bugs 12`: bugs per test. Values that can be read on the page come first. The report says how many were not tried.
- `--list`: print the bugs without planting them. The tests still run twice.
- `--fail-under 70`: exit 1 when the score is lower, to use it as a gate.
- `--workers`, `--grep`, `--env`, `--data-dir`, `--server` and `--var` work as in `healwright run`.

A run takes about as long as your tests times the number of bugs, so a nightly job or a run on a few important tests suits it better than every pull request.

## What it does not cover

- Only JSON that pages load themselves (fetch and XHR). Pages built on the server have nothing to break this way, and neither do answers from WebSockets or a service worker.
- Only web tests in Chromium. Data-driven tests use their first row, and quarantined tests are skipped.
- Answers a test fakes with its own [network rules](NETWORK.md) stay as they are.
- Tests with [MCP steps](MCP.md) fail on their own here, so they are left out.
- A missed bug that shows only in colours, images or layout is not noticed, because pages are compared by their text and form values.
- A high score means the tests notice wrong data. It says nothing about parts of the app no test opens.
