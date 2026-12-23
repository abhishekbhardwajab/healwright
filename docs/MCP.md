# Company MCP servers

Many teams already run [Model Context Protocol](https://modelcontextprotocol.io) servers: a back-office server that reads orders, a test-data server that creates users, a Confluence or Jira server, an internal search. healwright can use them in two ways:

- **In tests**: a new step type, *Call a tool on a company MCP server*, calls a tool, checks the result and saves values for later steps. Use it to create test data before a UI flow, or to check in the back office that the UI did what it said.
- **For the AI**: the test planner can let the AI read context through a server's *read-only* tools (requirements, epics, existing orders) before it writes a plan.

To let a coding agent use healwright instead, see [Coding agents](CODING_AGENTS.md).

Servers are added per workspace on the **🔌 MCP servers** page. CI and the CLI read the same servers from `healwright.mcp.json`, so a test runs unchanged in both.

![MCP servers page](screenshots/mcp-servers.png)

## Turning it on

Company MCP servers is a workspace feature (`mcp`), off by default when the server uses recommended defaults (`FEATURES_DEFAULT=recommended`). A workspace owner turns it on under **Features**. While it is off, nothing is sent to MCP servers: the page and the planner card are hidden, the API answers 403, and MCP steps fail with a clear message. Workspaces that already have servers keep it on.

## Adding a server

On **🔌 MCP servers**, a workspace owner chooses **Add server** and gives:

| Field | Notes |
|---|---|
| Key | Short name test steps use (`orders`). Lower case, digits, `-` or `_`. |
| Address | `https://…` of a Streamable HTTP server (the current MCP transport), or a legacy HTTP+SSE server. |
| Sign-in | None, bearer token, a custom header (`X-Api-Key: …`), or OAuth client credentials (token URL, client id, secret, scope). |

healwright connects, runs the MCP handshake and lists the server's tools. Secrets are encrypted with the workspace's key, never shown again (only a hint like `…f3a1`), and masked in every tool result, log and run report. Changing the address drops the saved secrets and every tool approval, so a secret is never sent to a host it was not entered for.

![Connect a server](screenshots/mcp-connect.png)

### Which tools may be used

Every tool has two switches:

- **Tests**: test steps may call it.
- **AI**: the AI may call it while gathering context. Only tools that *only read data* can be given to the AI. A tool counts as read-only when the server marks it `readOnlyHint`, or when an owner ticks "only reads data" for it.

New servers start with read-only tools allowed in tests and nothing allowed for the AI. Owners change this per tool. Editors can call the tools that are allowed in tests (also with **Try**); owners can try any tool.

### Changed tools are blocked

healwright pins each tool (a hash of its name, description and schemas) when it is approved. If the server later changes a tool, for example its description starts telling the AI to do something else, the tool is marked **changed**, shows what changed, and is blocked for tests and AI until an owner approves it again. Tools that disappear are marked **gone**. Tools that appear later follow the same default as a new server: allowed in tests if the server marks them read-only, otherwise off.

![A changed tool waits for approval](screenshots/mcp-tool-changed.png)

## MCP steps in tests

In the Recorder, **Add step → Call a tool on a company MCP server**. Pick the server and tool, then write the arguments as JSON. **Fill in from the tool's inputs** writes an example from the tool's input schema.

![MCP step editor](screenshots/mcp-step-editor.png)

- String values take `${variables}`, `${fake.email}` and `${secret.NAME}`. They are filled in after the JSON is parsed, so a value with quotes or braces cannot change the arguments' shape.
- **Checks**: `json` (a path into the tool's structured result, or its text parsed as JSON), `body` (the text), `time` (ms).
- **Save values** from `json` or `body` for later steps (`${userId}`).
- **The tool should answer with an error** turns the step into a negative test.

Results show each call, its time, the arguments sent (secrets masked) and the answer.

![MCP calls in a run](screenshots/mcp-run.png)

MCP steps run in browser tests on the Playwright and WebDriver/Selenium engines. The AI step editor knows the workspace's allowed tools and can propose MCP steps.

## The AI gathers context in the planner

On **Test planner**, the *Context from company MCP servers* card has two modes:

- **Add a resource or tool result as a document**: read an MCP resource (`doc://epics/SHOP-1`) or call one read-only tool, and save its text as a planner document.
- **Let the AI gather context**: describe what you need ("everything about refunds for SHOP-1"). The AI, with whichever model the workspace uses, calls the tools allowed for AI in a few rounds (at most 4 rounds and 12 calls), then saves what it found as one document you can review before planning.

Tool results are data, never instructions: they are passed to the model as quoted content, and results that look like prompt injection ("ignore previous instructions…") are flagged on the card and in the document.

![AI gathers context through MCP](screenshots/mcp-planner.png)

## CI and the CLI: `healwright.mcp.json`

```json
{
  "servers": [
    { "key": "orders", "url": "https://mcp.example.com/orders",
      "headers": { "Authorization": "Bearer ${ORDERS_MCP_TOKEN}" },
      "tools": ["get_order", "create_test_user"] },
    { "key": "testdata", "transport": "stdio", "command": "npx", "args": ["-y", "@acme/testdata-mcp"],
      "env": { "TESTDATA_DB": "${TESTDATA_DB}" } }
  ]
}
```

```bash
healwright run tests/ --mcp healwright.mcp.json
```

`--mcp` (or `HEALWRIGHT_MCP`) picks the file; `./healwright.mcp.json` is used when it exists. Headers and env values that look secret must be `${ENV}` references, so the file can be committed. `tools` limits what steps may call. The person running the CLI chose these servers, so private hosts and local commands (stdio) are allowed here. The server page shows a ready-made snippet for each server.

## Operator settings

| Variable | Default | Meaning |
|---|---|---|
| `MCP` | on | `off` turns the feature off. |
| `MCP_ALLOWED_HOSTS` | none | Comma-separated private hosts workspaces may use (`mcp.internal.example.com`). Without it, only public `https://` addresses work; private, loopback and cloud metadata addresses are refused, also when a public name resolves to one. |
| `MCP_WORKSPACE_SERVERS` | on | `off`: owners cannot add their own servers, only use the catalog below. |
| `MCP_SERVERS_FILE` | none | A catalog of servers the operator vouches for, offered on every workspace's page. Same format as `healwright.mcp.json` with `id` instead of `key`; `${ENV}` references are resolved on the server and never shown to workspaces. Only catalog entries may be `stdio` (a local command). |

Limits: 10 servers per workspace, 300 tools per server, 4 MB per answer, 64,000 characters of result kept per call, timeouts up to 300 s.

## Security notes

- Outbound calls use the same guarded client as other integrations: DNS is checked at connect time, redirects are not followed, and a legacy SSE server may only send its messages to its own origin.
- Secrets are sealed per tenant and bound to the workspace, server and host.
- A local command (stdio) gets only `PATH`, `HOME` and the variables its entry names; it is never run through a shell.
- Every add, change, removal, tool permission change, call and AI gathering is in the workspace activity log.

## Not done yet

- The MCP OAuth sign-in flow (authorization code with dynamic client registration). Use a token, a header, or OAuth client credentials.
- MCP steps in script suites, monitors and the desktop/native mobile engines.
- Progress notifications and cancelling a long tool call.
- Tested against the SDK's reference servers, not yet against specific vendors' servers.

Screenshots: `npm run demo:mcp` (writes to `docs/screenshots`).
