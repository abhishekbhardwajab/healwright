# Rerun new tests before they count

An unstable test costs most after it has joined the build, when it fails on other people's changes. `--prove` finds it on the pull request that adds it, by running every new or changed test several times.

```bash
# On a branch: run the tests the change can affect, then the new and changed tests 10 times
npx healwright run healwright-tests --changed origin/main --prove 10 --base-url http://localhost:3000

# A test you just recorded
npx healwright run healwright-tests/checkout.json --prove 10
```

In the GitHub Action, together with the [pull request check](PR_CHECK.md):

```yaml
      - uses: abhishekbhardwajab/healwright@main
        with:
          base-url: http://localhost:3000
          changed-only: true
          prove-new: 10
          pr-comment: true
```

## What happens

1. The normal run goes first. A test that fails there is not repeated.
2. With `--changed`, the tests whose own file is new or changed are repeated. Without it, every selected test is. A test that only uses changed [shared steps](SHARED_STEPS.md) is not repeated.
3. Each repeat has a new browser, new sign-ins and new [test data](TEST_DATA.md), with no retries of the test and no AI healing. Different tests run side by side with `--workers`, but a test never overlaps with itself.
4. In every second repeat, pages and data arrive 0.3 to 0.8 seconds later, because many unstable tests only pass while the server is fast. Turn this off with `--no-slow-server`. It applies to web tests in Playwright.
5. A test is done early after 3 failures at normal speed, or 3 with the slower server.

| Result | Meaning |
|---|---|
| Stable | It passed every time. |
| Unstable | It failed in some or all repeats at normal speed. |
| Slow server | It failed only with the slower server, so it probably needs to wait for something. |

A test that is not stable fails the run (exit code 1). The console, the HTML report, `results.json` (`proof`), the job summary and the pull request comment show how often it failed and the most common reason. The repeats are not part of the test counts, `junit.xml` or the dashboard.

A [quarantined](RETRIES.md) test is repeated too, but cannot fail the run. That includes tests [drafted by a coding agent](CODING_AGENTS.md) that nobody has approved yet.

## Good to know

- Passing 10 times does not prove a test is stable. A test that fails 1 time in 10 still gets through about a third of the time (0.9 to the power of 10), and with 30 repeats about 4% of the time.
- The repeats really do what the test does. A test that places an order places ten more.
- `--changed` recognises test files in the repository. Tests from a studio (`--server` or `--data-dir`) have no file to compare, so use `--prove` without `--changed` for them.
