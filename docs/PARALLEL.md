# Parallel runs: how many at once, and what limits it

`npm run parallel-load` measures the three ways tests run in parallel, at rising levels:

```bash
npm run parallel-load -- --mode cli    --levels 1,8,32,64        # healwright run --workers N
npm run parallel-load -- --mode studio --levels 2,4,8,16         # N runs started at once through the studio API
npm run parallel-load -- --mode grid   --levels 4,8,16 --browser chromium   # N WebDriver clients on /wd/hub
```

Each level runs 2 x N copies of a 5-step sign-in test on the bundled demo site. A level counts as **reliable** when every run passes, none is refused and none times out. Raw numbers are in [load/](load/).

**Machine:** 4 vCPU, 16 GB RAM, Node 22, Chromium 158. Measured on 2026-12-12.

## Before (main @ d817a3a)

| Path | Reliable today | What happens past it | Ceiling on this machine |
|---|---|---|---|
| Studio runs | **2 at once** (`maxExecutions` default) | The 3rd run is **refused** ("Execution capacity reached"). 8 at once means 12 of 16 refused | 165 runs/min |
| Grid sessions | **4 at once** (`GRID_MAX_SESSIONS`); 8 clients work because extras queue | Throughput flat from 8 sessions on. At 16, p95 is 3.6x a single session | 181-205 runs/min |
| CLI `--workers` | **64** (p95 3.9 s) | 128 still passes, but each test takes 7x longer | ~1,000 runs/min |

**Bottlenecks**

1. **Studio:** a fixed cap of 2 with no queue. The machine sat mostly idle (the Node process was 56% idle at 32 runs), but runs were refused anyway.
2. **Grid:** every session is a full Chromium plus a chromedriver, about 150 MB and a lot of CPU each. The machine's CPU was spent on browser chrome that headless sessions never show.
3. **CLI:** pure CPU in the browsers' renderers. All 4 cores were busy, and Node used under 40% of one core. We tried more browser processes (one per core), `--disable-gpu` and `--renderer-process-limit`. Each one stayed within ±15% (noise), so we kept none of them.

## After

| Path | Reliable now | Change |
|---|---|---|
| Studio runs | **8 at once, plus a queue** (16 clients: 32/32 passed, 453 runs/min, p95 2.2 s including the wait) | Runs past the slots wait first come, first served (`MAX_QUEUED_EXECUTIONS`, default 200, 50 per workspace) instead of being refused. Slots default to 2 per CPU core, at least 4 (`MAX_EXECUTIONS`). Queued runs show "queued" and can be stopped |
| Grid sessions | **8 at once by default; 16 clients reliable** (32/32, p95 2.6 s vs 5.4 s before, **381 vs 182 runs/min**) | Headless sessions on Playwright's Chromium run in its headless shell (same build, about half the CPU and memory). `GRID_MAX_SESSIONS` defaults to 2 per core (at least 4). Command logs are written off the event loop |
| CLI `--workers` | **64** (unchanged) | Already limited only by CPU. For more, split across machines with `--shard i/n` and `healwright merge` (docs/CI.md). Each machine adds its own ~1,000 runs/min |

The studio's default (2 to 8 slots on 4 cores) and its burst handling (16 clients at once: before, 75% refused; now 100% passed) more than double. The grid's reliable capacity doubles from 8 to 16 sessions at the same latency. A burst of 64 studio runs at once from one workspace runs 8, queues 50 and refuses the last 6 with 429 (the per-workspace queue limit, so one team cannot fill the server).

`tests/parallel.spec.ts` keeps this in CI:
- 8 runs on 2 slots all pass through the queue
- A full queue answers 429, and a queued run can be stopped
- A burst of 3x the default slots all pass
- 8 grid sessions at once in the headless shell all pass

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `MAX_EXECUTIONS` | 2 per CPU core, at least 4 | Studio runs at once |
| `MAX_QUEUED_EXECUTIONS` | 200 | Studio runs waiting for a slot (50 per workspace) |
| `GRID_MAX_SESSIONS` | 2 per CPU core, at least 4 | Grid sessions at once; more wait (`GRID_QUEUE_TIMEOUT`) |
| `GRID_HEADLESS_SHELL` | on | `false` runs headless grid sessions in the full Chromium |

**Caveats**
- The demo test is small. Heavy pages use more CPU per run, so measure your own suite with `--mode cli`.
- `browserName: "chrome"` goes to Google Chrome when it is installed, and that is the full browser. Ask for `chromium` to get the headless shell.
- The headless shell has no extensions and no visible window. Ask for `"healwright:options": { "headless": false }` (on a machine with a display) when a test needs the full browser.
