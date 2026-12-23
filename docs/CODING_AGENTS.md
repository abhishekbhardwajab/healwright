# Coding agents

`healwright mcp-server` lets a coding agent (Claude Code, Cursor, GitHub Copilot in VS Code, or any other MCP client) use your healwright tests while it changes your app. The agent can find the tests that cover a page, run them against your dev server, read why one failed, and draft a new test for you to review.

This is the opposite direction from [Company MCP servers](MCP.md), where healwright's tests call your company's servers.

## Set it up

Run it from the project that holds your exported tests. The default folder is `healwright-tests`; add another folder's name after `mcp-server` if yours differs.

**Claude Code**

```bash
claude mcp add healwright -- npx healwright mcp-server healwright-tests --base-url http://localhost:3000
```

**Cursor** (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "healwright": { "command": "npx", "args": ["healwright", "mcp-server", "healwright-tests", "--base-url", "http://localhost:3000"] }
  }
}
```

**VS Code** (`.vscode/mcp.json`)

```json
{
  "servers": {
    "healwright": { "type": "stdio", "command": "npx", "args": ["healwright", "mcp-server", "healwright-tests", "--base-url", "http://localhost:3000"] }
  }
}
```

Test passwords come from environment variables, as in CI (`TEST_PASSWORD=...`). Set them for the client, not in these files.

Then ask for something like *"Change the checkout button, then run the healwright tests that cover checkout."*

## What the agent can do

| Tool | What it does |
|---|---|
| `list_tests` | Lists tests; `search` looks in names, addresses and step text. |
| `get_test` | Shows a test's steps and locators, or its Playwright code. |
| `run_tests` | Runs up to 25 tests headlessly. Answers with what passed, the failing step, the error and the likely cause ([triage](TRIAGE.md)). With one failure it also sends the screenshot. |
| `get_failure` | Every step of a failed test, the server and console errors on the page, and the screenshot. |
| `draft_test` | Writes a new test into `<folder>/drafts` and runs it once. |

Runs are queued, one at a time. Results are kept until the agent disconnects (the last 20 runs).

## Drafts need a person

A drafted test is saved in [quarantine](RETRIES.md). It runs in CI and shows in reports, but cannot fail a build. When you have read it, approve it:

```bash
npx healwright quarantine remove healwright-tests/drafts/draft-guest-can-check-out.json
```

After that the agent can no longer change it. A draft must contain at least one check, and the agent cannot write any other test file through healwright.

## Limits on the agent

- **Sites.** Runs and drafts may only start on localhost, `--base-url`, the environment's address, and sites your approved tests were recorded on. Allow another with `--allow-site https://staging.example.com`. This covers the addresses a test opens, not links it follows from there.
- **Secrets.** A draft can fill in a secret only by the name of one your approved tests already use. Values are never shown to the agent.
- **Steps.** Drafts can open, click, type, choose, wait and check. They cannot upload files, call APIs or call MCP servers.
- **Protected environments** need `--confirm-protected`.
- `--no-drafts` removes `draft_test`. `--read-only` also removes running.

These limits apply to healwright's tools. An agent that can also edit files or run commands on your machine is limited by its own permissions, not by healwright.

Page text, errors and screenshots come from the app under test, and the agent is told to treat them as data. A hostile page could still try to mislead it, so keep the agent on sites you trust.

## Other test sources

`--data-dir <dir>` reads a studio's data folder and `--server <url>` a running studio (token in `STUDIO_TOKEN`). Tests can be listed and run from both. Drafts work with a test folder only.

Not supported yet: tests with [MCP steps](MCP.md), [server logs](LOGS.md) and AI healing in these runs. Use `healwright run` for those.

`healwright mcp-server --help` lists every option.
