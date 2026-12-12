# Robustness: malformed input and crash hunting

`npm run fuzz` boots a throw-away studio, creates one of everything (a test, a plan, an environment, a comment), then sends malformed input to **every API route** it finds in the server source: missing bodies, `null`, arrays, strings, numbers, every known field set to `null` / `[]` / `{}` / `0` / huge strings / `NaN`, and lists of half-built steps. After each route it re-reads the main pages (tests, test, lint, dashboard, planner, export) to catch saved data that breaks reading for everyone. It reports:

- **crash**: an answer whose message shows a null/undefined dereference (`Cannot read properties of undefined`, `is not a function`, `is not iterable`…)
- **5xx** and **hang** (no answer in 10 s)
- **poisoned**: a write that made a reading endpoint fail afterwards

`tests/fuzz-api.spec.ts` runs the same fuzzer in CI (114 routes, about 7,500 requests, ~10 s) and must report nothing.

## What it found (2026-12-12) and what changed

| Finding | Impact | Fix |
|---|---|---|
| A WebSocket frame of `null` (or `[]`, `1`) threw inside the socket handler | **The whole studio process stopped** for every user and every running test; any signed-in viewer could do it | Frames are shape-checked before use |
| `POST/PUT /api/tests` accepted any `actions` (`[null]`, `{type:"click"}` with no element, selectors that are not a list), `name` objects and `variables` of any shape | The test saved, then every page and run that read it failed: the workspace's lint page, exports, runs and the editor | `src/model/validate.ts` checks steps on the way in (API, recordings, CI test files), repairs what is safe (ids, page alias, metadata) and refuses the rest with a message naming the step |
| Tests saved before these checks | Same as above | Repaired once when the store loads: junk is dropped, steps that cannot run are kept but turned off and named "Needs fixing: …" |
| `PATCH /api/workspaces/:id` on a missing workspace, `POST /api/codegen` without a test, file-chooser uploads without a file list | Crash messages leaked internals | 404/400 with a real message; codegen leaves half-made editor steps out and lists them as warnings |
| A studio run whose engine or bookkeeping threw | Unhandled rejection: the run stayed "running" forever and held a slot (Node stops on unhandled rejections) | The run is marked failed with the reason, its slot is freed; the server entry point logs stray rejections instead of exiting |
