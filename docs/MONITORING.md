# Synthetic monitoring

Run one action as many times as you want, from one or more places at the same
moment, and get the status, load time and finish time of every attempt, plus
min, average, p50, p95, p99 and max for each place.

An action is one of:

| Kind | What one iteration does | Load time | Finish time |
|---|---|---|---|
| **HTTP ping** | One request (any method, headers, body) on a fresh connection | Time to first byte | Whole response read |
| **Page load** | Opens the page in a fresh browser context (cold cache, like a first visit) | The page's load event | Network quiet, or a CSS selector shown |
| **Recorded test** | Replays a web test from the workspace | The step you pick (default: the first page open) | The whole test |

HTTP iterations also report DNS, connect, TLS and size. Page loads report time to
first byte, DOMContentLoaded and first contentful paint. Recorded tests report
each step's time, and the run shows min/avg/p95/max per step.

## How many times, how many at once

Each monitor has:

- **Iterations**: how many times each location runs it (default 10, at most 1000).
- **At once (concurrency)**: how many iterations run in parallel per location
  (default 1, at most 20).
- **Pause between**: wait before each next iteration (ms), to spread a run out.
- **Time limit each**: an iteration slower than this fails.

So 100 iterations, 10 at a time, from 3 locations is 300 timed attempts, and all
three locations start at the same moment.

The caps protect the machines that do the work:

| Setting | Default | Raise with |
|---|---|---|
| Iterations per location | 1000 | `MONITOR_MAX_ITERATIONS` on the studio (up to 100000) |
| At once per location | 20 | `MONITOR_MAX_CONCURRENCY` on the studio (up to 200) |
| At once on one agent | 20 | `healwright agent --max-concurrency 50` on that machine |
| At once on the studio's own location | the monitor cap | `MONITOR_LOCAL_CONCURRENCY` |
| Monitor runs at once on the studio's own location | 2 | `MONITOR_MAX_LOCAL` (more wait in a queue) |

A monitor that asks for more than a location can do is not refused: that location
runs at its own limit, and the run says so ("Frankfurt ran 3 at a time (its
limit)"). The editor shows each location's limit next to its name and warns
before you save. Asking for more than the studio's caps is refused with the
maximum in the message.

## Pass or fail

A location passes when every iteration passed, unless you allow some failures,
and when it meets the budgets you set:

- **Load p95 under** (ms)
- **Finish p95 under** (ms)
- **Failures allowed** (%)

The run passes when every location passes. A location that could not run (its
agent is offline, the studio restarted) makes the run "Could not run", and the
other locations' numbers are still kept.

## Locations and agents

The studio is always a location ("Studio", this server), unless
`MONITOR_LOCAL=off` makes it agents only. To measure from somewhere else, add a
location on the Monitors page (workspace owners), copy its token (shown once),
and start an agent there:

```bash
# Any machine with Node.js 20+ and a healwright checkout
npx healwright agent --server https://studio.example.com --token hwa_…

# Docker (the image from this repository's Dockerfile)
docker run -d --restart unless-stopped --name healwright-agent \
  -e HEALWRIGHT_URL=https://studio.example.com -e HEALWRIGHT_AGENT_TOKEN=hwa_… \
  healwright node bin/healwright.mjs agent
```

The agent only connects out to the studio over HTTPS (long polls), so it works
behind NAT and firewalls with no inbound port. Run one per region, office or
data centre you want numbers from. For page and test monitors the machine needs
Chromium (`npx playwright install chromium`); without it, the location shows
"no browser (HTTP only)".

How a run goes:

1. The studio picks a start time a few seconds ahead and hands the job to every
   location of the monitor.
2. Each agent works out its clock difference from the studio, waits for the
   shared start time, and runs the iterations.
3. Iterations stream back as they finish (the page updates live), then the
   final result.
4. When every location is done, stats and budgets are worked out, the monitor's
   last result is updated, and destinations are told.

An agent that does not take its job within a minute is reported offline for
that run. A location can be paused (it stops taking jobs) or given a new token
(the old one stops working at once).

Agent options: `--max-jobs` (monitor runs at once, default 2),
`--max-concurrency` (iterations at once per run, default 20), `--network public`
(refuse private and loopback addresses; by default an agent may reach its own
network, which is usually why it is there; cloud metadata addresses are always
refused).

## Schedules and alerts

A monitor can run on a cron schedule (every 5 minutes, hourly, weekdays at 07:00,
in your time zone). A scheduled run is skipped, and the skip recorded, while the
previous run of the same monitor is still going.

Destinations come from the workspace's Alerts settings (Slack, Microsoft Teams,
email, Google Chat, Discord, webhooks). Each one hears about:

- **When it fails (and recovers)**: failed or could-not-run runs, and the first
  passing run after one, so a red alert always gets its green one.
- **When the result changes**
- **Every run**

The message lists each location with passed/total and load and finish p95, and
links to the run. Webhooks get the event `monitor.run` with a `monitor` object.

## Environments and secrets

Pick an environment and a monitor can use its base URL (write `/health` instead
of a full address) and its variables and secrets: `${NAME}` and
`${secret.NAME}` in the URL, headers and body of an HTTP monitor, and the usual
variables in recorded tests. Secrets go to the locations that run the monitor
(the studio and the workspace's own agents) and are masked in errors that come
back. A protected environment (production) can only be picked by a workspace
owner, because the monitor will run against it unattended.

## Who can do what

| | viewer | editor | owner |
|---|---|---|---|
| See monitors, locations, runs and numbers | ✓ | ✓ | ✓ |
| Add, change, run, stop and delete monitors | | ✓ | ✓ |
| Add, pause, re-token and remove locations | | | ✓ |
| Point a monitor at a protected environment | | | ✓ |

An agent's token only lets it take its own location's jobs and report on them.
It cannot read monitors, tests or anything else in the workspace.

## Command line

Run a check from wherever you are, with no studio:

```bash
healwright monitor https://example.com/health -n 100 -c 10 --load-p95 300
healwright monitor https://example.com --kind page -n 20 -c 4 --wait-for '#app'
healwright monitor tests/checkout.json -n 10 --finish-p95 8000 --json timings.json
```

It prints each iteration and the stats, and exits 1 when a budget is broken (so
it works as a CI gate). On a studio:

```bash
healwright monitor list --server https://studio.example.com
healwright monitor run "Checkout API" --server https://studio.example.com --wait
```

`--wait` prints every location's numbers and exits 0 passed, 1 failed, 2 could
not run.

## API

| Method | Path | Role |
|---|---|---|
| GET | `/api/monitors/info` | any (limits, queue) |
| GET, POST | `/api/workspaces/:id/monitors` | viewer, editor |
| GET, PATCH, DELETE | `/api/workspaces/:id/monitors/:mid` | viewer, editor, editor |
| POST | `/api/workspaces/:id/monitors/:mid/runs` | editor |
| GET | `/api/workspaces/:id/monitor-runs?monitorId=&limit=` | viewer (without iterations) |
| GET | `/api/workspaces/:id/monitor-runs/:rid` | viewer (with every iteration) |
| POST | `/api/workspaces/:id/monitor-runs/:rid/cancel` | editor |
| GET, POST | `/api/workspaces/:id/monitor-locations` | viewer, owner (POST returns the token once) |
| PATCH, DELETE | `/api/workspaces/:id/monitor-locations/:lid` | owner |
| POST | `/api/workspaces/:id/monitor-locations/:lid/token` | owner (new token) |
| POST | `/api/monitor-agent/poll`, `/api/monitor-agent/jobs/:job/progress`, `/api/monitor-agent/jobs/:job/result` | agent token |

## Hosted (SaaS) notes

Monitors, runs and locations belong to a workspace inside one tenant's store;
`docs/schema.sql` has the `monitors`, `monitor_runs` and `monitor_locations`
tables. Agent tokens are stored as hashes. A hosted deployment can run its own
fleet of agents per region as shared locations, and customers can add private
agents inside their networks for internal apps. The scheduler here runs in the
studio process; with several studio instances, claim due schedules in the
database (`FOR UPDATE SKIP LOCKED`), as for script suites.

## Not done yet

- Shared (tenant-wide) locations that every workspace can pick.
- Other browsers (Firefox, WebKit) for page monitors; Chromium only today.
- HTTP monitors through a corporate proxy on the agent machine.
- Trends across many runs beyond the last 30 (a chart per location over days).
