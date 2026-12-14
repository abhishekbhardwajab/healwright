# Alerts and integrations

healwright can tell your team about test health where they already work:

| Target | What it does |
|---|---|
| **Slack** | Posts to a channel through an incoming webhook. Optional mention (`<!here>`, a user group) on failures. |
| **Microsoft Teams** | Posts an Adaptive Card to a channel through a Workflows webhook. |
| **Jira** | Files one issue per test that really fails, comments on it while it stays open, files a new one after it is resolved, and comments when the test passes again. Jira Cloud and Data Center / Server. |
| **Webhook** | POSTs each alert as signed JSON to your own endpoint (PagerDuty or Opsgenie bridges, internal bots). |

Integrations belong to a workspace. **Owners** add, change, test and remove
them; **editors** can see which exist and their delivery log; viewers and
people outside the workspace cannot see them at all. Open **🔔 Alerts** in the
studio header, or use the API below.

![Alerts for a workspace: Slack with its delivery log, Jira and Teams](screenshots/demo/alerts.png)

## What gets sent

Each integration picks its events:

| Event | When |
|---|---|
| Test failures (`test.failed`) | A test failed and is **not** known to be flaky: a real failure. |
| Flaky tests (`test.flaky`) | A test passed only on retry, or failed but has been flip-flopping (see below). |
| Tests passing again (`test.recovered`) | A test this integration reported as failing passes again. |
| AI fixes to review (`heal.review`) | A run produced AI or fallback locator fixes that are waiting for review. |
| AI fixes applied automatically (`heal.applied`) | Fixes were saved without review (studio *auto* mode, or CI `--update-tests`). |
| CI run summary (`ci.summary`) | One message per uploaded `results.json`, with totals. |
| Visual changes (`visual.changed`) | Visual snapshot steps whose screenshot no longer matches the approved baseline, with the share of pixels and the AI verdict (Slack, Teams, webhooks). |
| Script suite results (`suite.run`) | A script suite (existing tests in any language, see [SCRIPTS.md](SCRIPTS.md)) finished a run: status, totals, first failures, schedule, commit. Turn it on here to hear about every suite; a suite can also pick destinations itself with *every run*, *only failures* or *only when the result changes*. Not for Jira (Jira files defects from the failing tests instead). |

Runs in Firefox or WebKit are named with their browser (`Checkout [WebKit]: failed at step 3`), and failure,
recovery and cool-down state is kept per test and browser, so a Chromium pass never "recovers" a WebKit failure
([CROSS_BROWSER.md](CROSS_BROWSER.md)).

Alerts are grouped: one CI upload with ten failures is one Slack message
listing them, not ten (Jira files one issue per test, at most 20 per upload).

**Real failure or flaky?** When a test fails, healwright looks at its last 14
days of history in the workspace, using the same scoring as the dashboard's
flaky ranking (retry passes, repeated pass/fail flips, the same commit both
passing and failing). If at least 20% of its recent runs show flaky behaviour,
the failure is reported as flaky, not as a failure, and Jira does not file an
issue for it (unless you add *Flaky tests* to the Jira integration). A test that
was green and then broke and stayed broken is a real failure.

**Where from.** By default only CI uploads alert (studio runs are usually someone
working on a test); tick *Studio runs* to include them. *CI branches* limits CI
alerts to branches such as `main, release/*`.

**No spam.** The same test is not reported again for the same event within
*Repeat after* minutes (default 60; 0 = every time). When a test passes again its
failure cool-down ends, so the next break is reported at once.

## Setting up

### Slack

1. In Slack, create an app (or use an existing one), turn on **Incoming
   Webhooks**, and add a webhook for the channel.
2. In healwright: **🔔 Alerts → + Slack**, paste the webhook URL, pick events.
3. **Send test** posts a sample message.

Only `hooks.slack.com` (and `hooks.slack-gov.com`) URLs are accepted. Test names
and errors are escaped, so a test called `<!channel>` cannot ping the channel.

### Microsoft Teams

1. In the Teams channel: **⋯ → Workflows → "Post to a channel when a webhook
   request is received"**, and copy the URL it gives you.
2. In healwright: **🔔 Alerts → + Microsoft Teams**, paste it.

Workflow (`*.logic.azure.com`, `*.powerplatform.com`) and legacy connector
(`*.webhook.office.com`) URLs are accepted.

### Jira

1. Create a bot account that can create issues and comments in the project.
   Jira Cloud: create an API token at id.atlassian.com → Security → API tokens.
   Data Center / Server: create a personal access token.
2. In healwright: **🔔 Alerts → + Jira**: the Jira URL, project key, issue type
   (default *Bug*), extra labels, sign-in type, the bot's email (Cloud) and the
   token.
3. **Send test** signs in and checks the project is reachable. It does not file
   anything.

Issues are labelled `healwright` (plus your labels) and contain the test, the
failed step, the error, and links to the CI run and the dashboard. healwright
remembers which issue belongs to which test: while that issue is open, further
failures add comments; once it is in a *done* status, the next failure files a
new issue. It never transitions or closes issues itself.

A self-hosted Jira on your company network needs an administrator to allow its
host: `INTEGRATION_ALLOWED_HOSTS=jira.corp.example:8443`.

### Email

Any SMTP server: Microsoft 365 (`smtp.office365.com`, port 587, STARTTLS),
Google Workspace (`smtp.gmail.com`, 587, with an app password), Amazon SES
(`email-smtp.<region>.amazonaws.com`, 587), SendGrid (`smtp.sendgrid.net`, user
`apikey`), Mailgun, or a company relay. Give the recipients (up to 25; use a
group address for more), the From address, the server, port and security
(`starttls` on 587, `tls` on 465). Messages are sent as plain text plus a simple
HTML version, with the same content as the chat messages.

The mail server must be on a public address and use TLS, like webhooks. A relay
on the company network goes in `INTEGRATION_ALLOWED_HOSTS` (as `host:port`);
only allow-listed relays may use `none` (no TLS). Header values are stripped of
line breaks, so a test name cannot add recipients. The password is sealed like
every other secret.

### Google Chat

In the space: *Apps & integrations → Webhooks → Add webhook*, then paste the
URL (`https://chat.googleapis.com/v1/spaces/…`). Text formatting and mentions in
test names and errors are neutralised.

### Discord

Channel settings → *Integrations → Webhooks → New webhook → Copy URL*. Messages
are embeds with mentions switched off (`allowed_mentions: none`), so a test
name cannot ping `@everyone`.

### Webhook

Give an https endpoint and, ideally, a signing secret (16+ characters). Every
request is a POST with:

```
Content-Type: application/json
X-Healwright-Event: test.failed
X-Healwright-Delivery: alert_…           (unique per alert)
X-Healwright-Timestamp: 1764612000      (unix seconds)
X-Healwright-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>
```

The body is the alert: `{ version: 1, id, kind, tenant, workspace, at, title,
source, ci, tests[], heals[], totals?, links }`. Verify it like this (Node):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
const expected = 'sha256=' + createHmac('sha256', SECRET).update(`${req.headers['x-healwright-timestamp']}.${rawBody}`).digest('hex');
const ok = timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-healwright-signature'] ?? ''));
// Also reject timestamps older than a few minutes, to stop replays.
```

## Security

- **Secrets are sealed.** Webhook URLs, API tokens and signing secrets are
  encrypted with the tenant's data key (AES-256-GCM, see `DATA_KEY`), separately
  from the rest of the data, so they stay encrypted even with
  `ENCRYPT_AT_REST=false`. The integration and workspace ids are sealed with
  them, so a sealed blob copied onto another integration will not open.
- **Never shown again.** The API returns only a hint (`hooks.slack.com/…3kXz`).
  Editing an integration without typing a secret keeps the saved one.
- **Never logged.** Delivery errors name the host and HTTP status only; any
  secret value or URL path echoed back by the target is removed before the error
  is stored, returned or written to the server log. The activity trail records
  who changed which integration, never the values.
- **No requests into your network (SSRF).** Targets must be https on a public
  address. The address is checked when the connection is made (so DNS cannot be
  switched after the check), redirects are not followed, and replies are read up
  to 64 KB. Exceptions are only the hosts in `INTEGRATION_ALLOWED_HOSTS`.
- **Escaping.** Test names, step names and errors are escaped for Slack mrkdwn,
  Teams Markdown and Jira wiki markup, so recorded page text cannot add
  mentions, links or macros.
- **Rate limited.** *Send test* counts as an expensive request.

## Delivery

Deliveries run in the background, one queue per integration. Network errors,
HTTP 429 (honouring `Retry-After`, up to 30 s) and 5xx are retried twice (after 2
and 10 seconds); other errors are not. Each integration keeps its last 50
deliveries (**Log** in the Alerts panel), and the last result is shown on the
integration. Failed deliveries are also written to the server log (without
secrets).

## API

All under `/api`, with the usual sign-in (session cookie or API token).

| Method | Path | Role | |
|---|---|---|---|
| GET | `/integrations/providers` | any | Available types, their fields and events |
| GET | `/workspaces/:id/integrations` | editor | List (no secrets) |
| POST | `/workspaces/:id/integrations` | owner | `{ kind, name?, enabled?, events?, filters?: { sources?, branches? }, cooldownMinutes?, config?, secrets? }` |
| GET | `/workspaces/:id/integrations/:iid` | editor | One integration |
| PATCH | `/workspaces/:id/integrations/:iid` | owner | Same fields; a secret set to `""` or `null` is removed, a missing one is kept |
| DELETE | `/workspaces/:id/integrations/:iid` | owner | |
| POST | `/workspaces/:id/integrations/:iid/test` | owner | Sends a test message now and returns the delivery |
| GET | `/workspaces/:id/integrations/:iid/deliveries` | editor | Last 50 deliveries |

Example: Slack for failures on `main`, from CI:

```bash
curl -X POST "$STUDIO/api/workspaces/default/integrations" \
  -H "Authorization: Bearer $HEALWRIGHT_TOKEN" -H "Content-Type: application/json" \
  -d '{"kind":"slack","name":"#qa-alerts","events":["test.failed","test.flaky","heal.review"],
       "filters":{"sources":["ci"],"branches":["main"]},
       "secrets":{"webhookUrl":"https://hooks.slack.com/services/…"}}'
```

## Adding a target

A target is an `IntegrationProvider` (`src/integrations/types.ts`): a `kind`,
the fields it needs (marked `secret` where they are), the events it supports, a
`validate()` and a `send(alert, target, ctx)`. Use `ctx.http` for requests (it
applies the network guard) and `ctx.state` for anything to remember per
integration (as Jira does for issue keys). Register it with
`startServer({ integrations: { providers: [myProvider] } })`; the settings UI
builds its form from the provider's fields.

In a hosted, multi-tenant deployment the store is per tenant, secrets are sealed
with the tenant's KMS key through the same `KeyProvider`, and
`docs/schema.sql` has the tables (`integrations`, `integration_state`,
`integration_deliveries`, all keyed by `tenant_id`).

## Configuration

| Env var | Default | |
|---|---|---|
| `PUBLIC_URL` | unset | The studio's public address, for "Open dashboard" links in alerts. Without it, alerts carry only the CI run link. |
| `INTEGRATION_ALLOWED_HOSTS` | unset | `host` or `host:port`, comma-separated: targets that may be on a private network and may use http. |
| `ALERTS` | on | `off` turns the feature (and its API) off. |
