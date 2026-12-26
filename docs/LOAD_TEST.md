# Load test

`npm run load-test` starts a throwaway studio in a child process (team sign-in, localhost only, its own temp data folder), seeds it with 300 tests and 200 CI uploads (5,000 run records), then drives each endpoint family at a fixed concurrency. It reports throughput, latency percentiles, errors, the server's **event-loop delay** (how long every other request has to wait) and memory.

```bash
npm run load-test                                   # 10 s per scenario, 32 connections
npm run load-test -- --duration 30 --concurrency 64
npm run load-test -- --only insights,ci-upload --json out.json
npm run load-test -- --target http://localhost:3000 --token hwt_...   # a studio you already run (yours only)
```

Scenarios: `health`, `auth-me`, `list-tests`, `get-test`, `export-spec`, `insights` (dashboard), `run-history`, `autosave`, `ci-upload` (results.json, 25 tests each), `login` (scrypt), `ws-fanout` (100 WebSocket clients receiving every comment), `replay` (real Chromium runs), and with the default rate limits on: `rate-limited`, `login-limited`.

## Results (2026-12-05)

4 vCPU Xeon 2.3 GHz, Node 22, 15 s per scenario, 32 connections (8 for ci-upload and login). Raw numbers: [load/results-2026-12-05.json](load/results-2026-12-05.json).

Cells are **req/s / p99 latency ms / server event-loop p99 ms**.

| Scenario | Before fixes | After fixes |
|---|---|---|
| health | 10,064 / 9 / 17 | 11,229 / 9 / 16 |
| auth-me | 11,759 / 8 / 16 | 9,655 / 9 / 17 |
| get-test | 11,470 / 7 / 16 | 9,041 / 11 / 18 |
| export-spec | 8,618 / 8 / 16 | 8,600 / 9 / 16 |
| list-tests (300 tests) | 663 / 95 / 90 | 582 / 110 / 82 |
| **insights (dashboard)** | **97 / 663 / 424** | **6,402 / 13 / 19** |
| run-history (200 rows) | 445 / 138 / 100 | 450 / 142 / 95 |
| autosave | 6,329 / 15 / 20 * | 5,743 / 57 / 69 |
| **ci-upload** | **37 / 528 / 280** | **1,344 / 40 / 55** |
| **login** | **31 / 582 / 365** | **107 / 715 / 15** |
| ws-fanout (100 sockets) | – | 581 saves/s, 200 messages each, p99 29 |

\* Before the fix, autosave looked fast because the store **never wrote to disk while saves kept coming** (see bottleneck 1).

Browser replays (5-step login test on the demo site): 2 run at once by default (`maxExecutions`); 12 requested at once → 2 accepted, 10 refused with "capacity reached" (no queue). Sustained: **112 runs/min**, p50 0.9 s per run. Server RSS stays ~530 MB.

Rate limits (defaults): one client flooding `/api/auth/me` got 349 answers and 88,201 `429`s in 5 s while latency stayed at 5 ms p99. Password guessing: 22 attempts checked in 5 s, the rest refused.

## Bottlenecks found and fixed

1. **Store writes starved under load (data-loss risk).** `db.json` writes were debounced, so constant autosaves or CI uploads postponed the write forever; a crash would lose everything since the last quiet moment. Now a throttle (a pending write is kept), with the wait scaled to 4x the last write time so writing never takes more than ~20% of the server.
2. **Run-history trimming sorted 50,000 records on every save** once the cap was reached (multi-second stalls on CI uploads). Now trims to 95% in one go.
3. **Password hashing blocked the event loop.** `scryptSync` on every login stalled every other request ~50 ms each. Now async (libuv thread pool): event-loop p99 during logins 365 ms → 15 ms.
4. **Dashboard recomputed every run on every view.** Now cached per workspace and query until run history changes (max 60 s): 97 → 6,400 req/s.

## Where it stops being usable (2026-12-26)

Simulated people, each with one open tab, doing something every 3 to 7 seconds, on 4 vCPU.

| What grows | Before | Now |
|---|---|---|
| People behind one address (office, VPN, HTTPS proxy) | 20: 25% of actions refused; 25: 74% | 100: none refused. Limits count per signed-in person |
| Studio runs | Kept forever. At about 60,000 `db.json` passed Node's longest string (512 MB) and the studio exited on every save | The newest 5,000 are kept in full (`STUDIO_RUNS_KEEP`), plus the last run of every test |
| Recordings at once | 3, on any machine | 2 per core (`MAX_RECORDINGS`); 24 stayed smooth on 4 cores with the small demo site |
| A save that fails (full disk) | The studio exited | It keeps running, refuses new changes with a clear message (507), and tries again every 10 s |

With rate limits off, to see what the server itself can take, it handled 300 active people with p95 under 1 s; at 400 it was 1.3 s, at 800 over 10 s (500 tests, 5,000 runs).

## Remaining limits (not fixed)

- **Whole-file store.** Every save rewrites `db.json` and everyone waits while it does: about 0.5 s with 5,000 history records and 5,000 studio runs, and about 1.5 s at the caps (50,000 history records, 5,000 studio runs; it was 4 s with 50,000 of each). The real fix is the Postgres store from `docs/schema.sql` (or SQLite for single-node), which the `Store` port already allows.
- **list-tests / run-history** sort in memory. Since 2026-12-26 both can be read in pages (`?limit=`, then `?cursor=` with the `X-Next-Cursor` of the page before), the studio asks for tests without their steps (`?view=list`), and responses are compressed. The numbers above are from before that.
- **Single process.** Rate limiter, SSO state and sessions are in memory; running more than one instance needs the pluggable shared stores (`BucketStore`, `SsoStateStore`).
