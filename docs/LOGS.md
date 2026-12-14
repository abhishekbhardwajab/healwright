# Server logs during runs

A UI test only sees what the browser sees: "Order placed" did not appear. The
reason is usually in the app's own logs, minutes later, in another tool. The
**🪵 Server logs** page connects those tools so the reason shows up on the run
itself, next to the step it happened in, while the run is still fresh.

![A run with a known bug and an expected error](screenshots/server-logs-run.png)

## How it works

1. A workspace owner adds one or more **log sources** (Server logs → Log sources).
2. After every studio run (and every attempt, before deciding on a retry),
   healwright asks each source for entries at or above the source's level, from
   a few seconds before the run started to a few seconds after it ended.
3. Each entry is **masked** (passwords, tokens, `Authorization` headers, JWTs,
   card-like numbers and the run's own secrets) and **fingerprinted**: the
   first line of the message with ids, numbers, quoted values, UUIDs, emails,
   IPs and timestamps replaced, plus the service. Repeats in one run are counted,
   not repeated.
4. Each error is placed on the **step** that was running when it was logged
   (lines between steps belong to the step before; lines before the first step
   are "outside a step").
5. The workspace's **decisions** are applied (below), and the failure triage is
   sharpened:
   - a *linked* error at the failing step (or the step just before it, e.g. the
     click whose request failed) makes the verdict **Known issue SHOP-482**;
   - a *new* error there turns "behaviour changed", "too slow" or "unclear" into
     **Product bug: Server error in checkout-api: …**;
   - for "element not found", "environment" or "test data" the log line is added
     as evidence but the verdict stays.
   Either way a server bug at the failing step is **not retried** (a re-run hits
   the same bug).
6. The run's errors are counted into **Known errors** (seen in N failed / M
   passed runs, which tests, last seen).

A source that is down, slow (15 s limit) or refuses the credentials is reported
on the run as a warning; the run itself is never failed by it.

## Decisions

On the Server logs page, or with **Decide** on a run:

| Decision | Meaning | On later runs |
|---|---|---|
| 🔗 **Known bug (Jira)** | Already filed as `SHOP-123` | Shown as "known bug SHOP-123"; the failure's verdict is "Known issue SHOP-123"; Jira alerts **comment on that issue** instead of filing a new one (if it is resolved, a new issue is filed) |
| 🙈 **Ignore** | Noise | Hidden from the run (only counted) and never the cause of a failure |
| ➡️ **Pass through** | Expected | Still shown, marked "expected", never the cause of a failure |

**Clear** makes it new again. Every change keeps the previous decision in the
error's history and is written to the activity trail.

### Learning from the team

- **Filing a bug** from a run (🐞 Bug reports → File in Jira) links the new
  errors at the failing step to the issue that was created.
- **A Jira alert** that files an issue for a failing test does the same.
- These *learned* decisions apply at once but are marked **review** (filter
  "To review") until someone presses **Looks right** or changes them. A person's
  decision is never overwritten by a learned one.
- **Suggestions** (not applied automatically): an undecided error that reads
  like one the team already decided about (same service, ≥ 75% the same words)
  gets "Looks like an error the team linked to INV-7"; one that shows up almost
  only in runs that passed (≥ 5 runs, ≥ 80% passing) gets "probably harmless".
- **Find in Jira** searches open issues of the workspace's Jira project for the
  error's telling words (exception names, class.method), so an existing issue
  can be linked with one click.

## Connectors

| Kind | Reads | Credentials | Query |
|---|---|---|---|
| `splunk` | REST `services/search/jobs/export` (Enterprise or Cloud, port 8089) | authentication token | SPL without time limits, e.g. `index=shop sourcetype=checkout-api` |
| `loki` | `loki/api/v1/query_range`, directly or through Grafana's data source proxy (`via: grafana` + data source UID) | Grafana service account token, or Loki user + token / bearer; optional `X-Scope-OrgID` | LogQL stream selector, e.g. `{app="shop", env="staging"}` |
| `datadog` | `api/v2/logs/events/search` (set the API URL for your site) | API key + application key (`logs_read_data`) | Datadog search, e.g. `service:checkout env:staging` |
| `elastic` | `<index>/_search` (Elasticsearch, Elastic Cloud, OpenSearch) | API key, or user + password | query string, e.g. `service.name:checkout` |
| `http` | any GET/POST endpoint returning JSON; `{from}` `{to}` `{fromSec}` `{toSec}` `{fromIso}` `{toIso}` `{query}` `{limit}` `{minLevel}` placeholders | one header (default `Authorization: Bearer …`) | whatever the endpoint takes |

healwright adds the time window and an error filter to every query. Each source
also has: lowest level (default `error`), environments it applies to (empty =
every run), and seconds to read before / after the run (default 5 / 5; the
studio waits at most 10 s after a run for late lines).

More kinds can be registered: `startServer({ logs: { connectors: [myConnector] } })`
with the `LogConnector` interface in `src/logs/types.ts`.

## Security

- Log source URLs go through the same outbound guard as alerts: https only, no
  private or loopback addresses, DNS checked at connect time, no redirects.
  `LOG_ALLOWED_HOSTS` (default: `INTEGRATION_ALLOWED_HOSTS`) allows a self-hosted
  Splunk, Loki or Elasticsearch on the company network (and plain http to it).
- Secrets are sealed with the tenant's data key, bound to the source and
  workspace, never returned by the API (only a hint like `••••3kXz`), and
  redacted from error messages. **Changing a source's host drops its saved
  secrets** unless they are entered again, so a token cannot be redirected.
- Roles: viewers see known errors; editors see sources and decide; owners add,
  change, test and remove sources.
- Log lines are masked before they are stored, clipped to 1,000 characters, and
  capped (500 entries read per source per run, 50 distinct errors kept per run,
  10 per run in history, 2,000 known errors per workspace).
- `LOGS=off` (or `startServer({ logs: false })`) turns the feature off.

## CI: `healwright run --logs`

The CLI reads `./healwright.logs.json` when it exists (or `--logs <file>`,
or `HEALWRIGHT_LOGS`; `--no-logs` skips it):

```json
{
  "sources": [
    { "kind": "loki", "name": "Loki staging",
      "config": { "baseUrl": "https://grafana.example.com", "via": "grafana", "datasourceUid": "P8E80F9AEF21F6940" },
      "secrets": { "token": "${GRAFANA_TOKEN}" },
      "query": "{app=\"shop\", env=\"staging\"}", "minLevel": "error", "padAfterSec": 10 }
  ],
  "known": [
    { "fingerprint": "lf_3f1c9a0b5d2e7f41", "action": "link", "issueKey": "SHOP-482" },
    { "match": "connection pool exhausted", "action": "ignore" }
  ]
}
```

Secrets must be `${ENV_VAR}` references, so the file can be committed. The
`known` list is what **⬇ Decisions for the CLI** on the Server logs page
downloads (by fingerprint); `match` entries are plain text rules. Results carry
each attempt's `serverLogs`, the HTML/JUnit reports show the sharpened triage,
and when the report is uploaded to the studio the **workspace's** decisions are
applied again (they win over the file) and the errors are counted into Known
errors.

## API

| Method | Path | Role |
|---|---|---|
| GET | `/api/logs/connectors` | signed in |
| GET/POST | `/api/workspaces/:id/log-sources` | editor / owner |
| PATCH/DELETE | `/api/workspaces/:id/log-sources/:sid` | owner |
| POST | `/api/workspaces/:id/log-sources/:sid/test` `{ minutes }` | owner |
| GET | `/api/workspaces/:id/log-errors?status=new\|review\|link\|ignore\|pass\|all&q=` | viewer |
| GET | `/api/workspaces/:id/log-errors/:fingerprint` | viewer |
| PUT | `/api/workspaces/:id/log-errors/:fingerprint/decision` `{ action: "link"\|"ignore"\|"pass"\|null, issueKey?, issueUrl?, note? }` | editor |
| POST | `/api/workspaces/:id/log-errors/:fingerprint/confirm` | editor |
| POST | `/api/workspaces/:id/log-errors/:fingerprint/jira-search` | editor |
| DELETE | `/api/workspaces/:id/log-errors/:fingerprint` | editor |
| GET | `/api/workspaces/:id/log-errors-export` | viewer |

Runs carry `execution.serverLogs` (`RunLogs` in `src/logs/types.ts`) and history
records carry `run.logs` (`RunLogsRecord`).

## Not done yet

- Logs are read once the run (attempt) ends, not streamed while each step runs.
- Metrics and traces (Grafana dashboards, Prometheus, Datadog APM, OpenTelemetry
  traces by trace id) are not read; only logs.
- The linked Jira issue's status is checked only when an alert is sent; the run
  view does not say "SHOP-482 was resolved but the error is back".
- Learning from how issues are written (summary, labels, components the team
  uses) is a separate feature.
- Only the JSON-file store implements it; `docs/schema.sql` has the
  `log_sources` and `known_log_errors` tables for a database adapter.

![Known errors and decisions](screenshots/server-logs-known-errors.png)
