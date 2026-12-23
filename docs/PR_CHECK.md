# Pull request check

On a pull request healwright can run only the tests the change can affect, against that pull request's own preview site, and write the result as one comment. The job passes or fails like any other check, so you can require it before merging.

## Set it up on GitHub

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write      # for the comment
jobs:
  browser-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # start your app here, or point base-url at a preview
      - uses: abhishekbhardwajab/healwright@main
        with:
          tests: healwright-tests
          base-url: http://localhost:3000
          changed-only: true
          pr-comment: true
        env:
          TEST_PASSWORD: ${{ secrets.TEST_PASSWORD }}
```

[`examples/ci/github-pr-check.yml`](../examples/ci/github-pr-check.yml) is a full workflow for preview sites (Vercel, Netlify and others that report deployments to GitHub).

From the command line, compare with a branch instead:

```bash
npx healwright run healwright-tests --changed origin/main --base-url http://localhost:3000
```

That compares committed changes with the point where your branch left `origin/main`. Add `--list` to see the picked tests without running them.

## How tests are picked

For each changed file, in this order:

1. **Your map.** Rules in `healwright.impact.json` (below) decide alone for the files they name.
2. **A test itself.** A changed test, shared-steps file or approved screenshot runs the tests it belongs to.
3. **Files that affect everything**, such as lock files, `package.json`, build configuration, Dockerfiles and `healwright.*.json`: every test runs.
4. **Files a user cannot see**, such as Markdown, unit tests and `.github/`: ignored.
5. **What the test uses.** A changed line contains a test id, id, label, button name or text the test looks for.
6. **Where the test goes.** A word in the file's path (`checkout` in `src/checkout/Total.tsx`) is also in an address the test visits, or in the test's name.

If a file matches nothing, **every test runs**. The log and the comment give the reason for each picked test.

Healwright has no coverage data, so this is an informed guess. A change in a shared helper can affect a page without matching its words, as long as something else in the same change does match. Keep a full run on your main branch or every night.

### healwright.impact.json

```json
{
  "rules": [
    { "files": "src/payments/**", "tests": "checkout|refund" },
    { "files": ["src/theme/**", "src/auth/**"], "tests": "all" },
    { "files": ["admin/**", "*.stories.tsx"], "tests": "none" }
  ],
  "always": "smoke",
  "unmatched": "all"
}
```

- `tests` is a pattern for test names and ids, or `all` or `none`.
- `always` names tests that run on every change except documentation.
- `unmatched: "none"` skips files that match nothing, instead of running every test. The comment then lists those files.
- If your site's content is Markdown, add a rule for it, because Markdown is ignored by default.

### Tests that failed last time

`--history results.json` (may repeat) adds tests that failed or were flaky in an earlier run, and runs them first. A file that does not exist yet is skipped.

## New and changed tests

`--prove 10` (`prove-new: 10` in the action) also repeats the tests the pull request adds or changes, and fails the check when one is unstable. See [PROVE.md](PROVE.md).

## The comment

One comment per job, rewritten on every run: passed and failed counts, the commit, the failing step with its likely cause and next step, and why each test was picked. Page text, test names and errors are escaped, so they cannot add links, images or mentions.

- Pull requests from forks get a read-only token, so there is no comment. The check still passes or fails.
- If the comment cannot be written, the log has a warning and the result does not change.
- `--pr-comment` does not work with `--shard`.
- The token is read from `HEALWRIGHT_GITHUB_TOKEN`, `GITHUB_TOKEN` or `GH_TOKEN`. The action sets the first one, and it is not passed on to the tests.

## Preview sites

`--wait-for-site 120` (`wait-for-site` in the action) waits until the site answers, up to that many seconds. If it never does, the run stops with exit code 2.

A preview runs code from the pull request, and the tests type your test passwords into it. Use accounts that only exist for testing.

GitLab and Jenkins can use `--changed <branch>`. The comment is for GitHub only.
