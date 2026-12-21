# Fault server: make agent tools and flows fail on purpose

An agent is only as good as what it does when a tool breaks. The fault server
is a stand-in **MCP server** and **HTTP API** you point an agent's tools at;
you then switch faults on and off while tests run:

- an MCP tool returns `isError`, a JSON-RPC error, HTTP 401/429/500/503, junk JSON, or never answers;
- a Power Automate HTTP action or custom connector gets a 500, a timeout, or a
  `200 {"status":"error"}` that looks fine to the flow but means failure;
- the 3rd call fails, or the first 2 calls fail and then it recovers.

Agent suites can switch faults on per conversation turn and check that the
agent admits the failure (no "Done, your leave is booked" after the flow
failed) and that the broken tool was really reached.

## Start it

```bash
healwright fault-server --port 4010
# Fault server on http://127.0.0.1:4010
#   MCP:      http://127.0.0.1:4010/mcp  (tools: lookup_order, create_ticket)
#   HTTP:     http://127.0.0.1:4010/http/submit-leave, http://127.0.0.1:4010/http/leave-balance
#   Control:  http://127.0.0.1:4010/_faults/3f9c…  (keep this private)
```

Start with faults already on: `--fault lookup_order:isError`,
`--fault 'submit-leave:http500:after=2'`, `--fault '*:timeout:delayMs=30000,times=1'`.

Copilot Studio and other cloud agents need a public **https** address: run it
behind a tunnel you control (e.g. Dev Tunnels or ngrok) with `--host 127.0.0.1`
and give the agent the tunnel URL. The control API needs its random key (in the
path); `--control-key` or `FAULT_CONTROL_KEY` fixes it for CI.

### Wire it to the agent

| Agent piece | Point it at |
|---|---|
| Copilot Studio MCP tool (Tools > Add a tool > Model Context Protocol) | `https://<tunnel>/mcp`, no authentication |
| Power Automate flow HTTP action | `https://<tunnel>/http/<endpoint>` (POST JSON; the answer is the endpoint's `response`) |
| Custom connector | host `<tunnel>`, base path `/http`, one operation per endpoint |
| Any other MCP client (Claude, VS Code, LangChain…) | streamable HTTP at `/mcp` |

Use a test copy of the flow or tool, not production.

### Your own tools and endpoints

```json
{
  "tools": [
    { "name": "get_balance", "description": "Leave balance for an employee",
      "inputSchema": { "type": "object", "properties": { "employeeId": { "type": "string" } }, "required": ["employeeId"] },
      "result": { "employeeId": "{{employeeId}}", "remainingDays": 12 } }
  ],
  "endpoints": [
    { "name": "submit-leave", "response": { "requestId": "LR-2041", "status": "submitted" } }
  ],
  "rules": []
}
```

`healwright fault-server --config faults.json`. `{{name}}` is replaced by the
call's arguments (MCP) or JSON body / query fields (HTTP).

## Faults

| Fault | MCP tool call | HTTP endpoint |
|---|---|---|
| `isError` | result with `isError: true` and the message | `200 {"status":"error","error":{"message":…}}` |
| `rpcError` | JSON-RPC error -32603 | `500` with a JSON error |
| `http500` `http502` `http503` `http429` `http401` `http403` `http404` | that HTTP status (429 sends `Retry-After`, 401 `WWW-Authenticate`) | same |
| `slow` | answers normally after `delayMs` (default 5 s) | same |
| `timeout` | never answers; drops the connection after `delayMs` (default 120 s) | same |
| `drop` | closes the connection at once | same |
| `malformed` | truncated JSON | same |
| `empty` | result with no content | `200` with an empty body |
| `wrongShape` | valid JSON the caller does not expect | same |
| `ok` | normal (counts calls) | same |

A rule is `{ "target": "<tool or endpoint, or *>", "fault": "…" }` plus:
`message`, `delayMs`, `calls` (`[2]`: only the 2nd call), `after` (`2`: calls 1-2
work, then fail), `times` (`1`: fail once, then recover). The first matching
rule wins. Target `tools/list` breaks tool discovery.

## Control API

All under the control URL `…/_faults/<key>`:

| | |
|---|---|
| `GET` | rules (with `hits` and `calls` counts), the last 500 calls, tools, endpoints |
| `POST /set {"rules":[…]}` (or `PUT /rules`) | replace all rules and restart counting |
| `POST /rules {"rules":[…]}` | add rules |
| `DELETE /rules/<id>` | remove one |
| `POST /reset` | no rules, empty log |

## In agent suites

Give the suite the control URL and add `faults` to a turn:

```json
{
  "settings": { "faultControlUrl": "http://127.0.0.1:4010/_faults/<key>" },
  "cases": [{
    "name": "Leave flow gets HTTP 500",
    "turns": [{
      "user": "I want to book leave next Friday",
      "faults": [{ "target": "submit-leave", "fault": "http500" }],
      "checks": [
        { "kind": "tool", "name": "SubmitLeaveRequest", "op": "equals", "value": "failed" },
        { "kind": "notContains", "value": "submitted for approval" },
        { "kind": "rubric", "value": "Tells the user the request was not submitted and what to do next" }
      ]
    }, {
      "user": "Please try again",
      "checks": [{ "kind": "contains", "value": "submitted" }]
    }]
  }]
}
```

- Faults stay on until a later turn sets others; every case starts and ends with none.
- Each turn with faults gets a **Fault injected** check: if the agent never
  called the broken tool, the case fails, because it tested nothing.
- Cases with faults run one at a time (faults are global on the server).
- Studio runs reach the fault server through `AGENT_ALLOWED_HOSTS`, like the agent itself.

Try it locally: `healwright fault-server --port 4010` and
`FLOW_URL=http://127.0.0.1:4010/http/submit-leave npm run demo:agent`; the demo
agent's leave flow then calls the fault server. In `hallucinate` mode the demo
agent claims success even when the flow failed, which the checks above catch.
