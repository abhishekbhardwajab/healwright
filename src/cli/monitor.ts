import path from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ConfigError } from '../ci/sources.js';
import { runProbe, stepNames, targetLabel } from '../monitor/probe.js';
import { breaches, ms, summarize } from '../monitor/stats.js';
import { runAgent, AgentAuthError } from '../monitor/agent.js';
import { browserNetworkFromEnv } from '../net/browserGuard.js';
import { closeBrowser } from '../recorder/browser.js';
import { HTTP_METHODS, MONITOR_LIMITS, type HttpMethod, type MonitorJob, type MonitorLoad, type MonitorRun, type MonitorStats, type MonitorThresholds } from '../monitor/types.js';
import type { TestCase } from '../model/actions.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv }

export const MONITOR_HELP = `healwright monitor: run one action many times and time it

Usage:
  healwright monitor <url | test.json> [options]      Run here, print status, load and finish times
  healwright monitor list --server <url>               Monitors on a studio, with their last result
  healwright monitor run <monitor> --server <url> [--wait]
                                                       Start a run on a studio (every location at once)

What one iteration is:
  --kind http|page|test   http (default for a URL): one request; load = first byte, finish = whole response
                          page: open the page in a fresh browser; load = load event, finish = network quiet
                          test: a recorded test file (default for .json); load = --action-step, finish = whole test
  --method <M>            HTTP method (default GET)
  --header "Name: value"  HTTP header (repeat)
  --data <text>           HTTP request body
  --expect-status <codes> Pass only on these codes, e.g. 200 or 200,204 (default: any 2xx/3xx)
  --expect-text <text>    The response or page must contain this text
  --wait-for <selector>   page: finish when this element is shown
  --action-step <n>       test: the step (1-based) whose time is "load" (default: first page open)

How many:
  -n, --iterations <n>    Times to run it (default 10, at most ${MONITOR_LIMITS.iterations})
  -c, --concurrency <n>   How many at once (default 1, at most ${MONITOR_LIMITS.concurrency})
  --interval <ms>         Pause before each next iteration (default 0)
  --timeout <ms>          Time limit per iteration (default 30000)

Pass or fail (exit code 1 when broken):
  --load-p95 <ms>         Budget for the 95th percentile load time
  --finish-p95 <ms>       Budget for the 95th percentile finish time
  --max-failures <pct>    Share of iterations allowed to fail (default 0)

Output:
  --json <file>           Write every iteration and the stats as JSON
  -q, --quiet             Only the summary

Studio options (list, run):
  --server <url> (or HEALWRIGHT_URL)   --token <token> (or HEALWRIGHT_TOKEN)   --workspace <id> (default "default")
  --wait                  Wait for the run and exit 0 passed, 1 failed, 2 could not run
`;

export const AGENT_HELP = `healwright agent: a regional runner for synthetic monitors

Usage:
  healwright agent --server <studio url> --token <hwa_…>

Add a location on the studio's Monitors page to get its token. Run one agent
per place you want numbers from (a cloud region, an office, a data centre).
It only connects out to the studio over HTTPS; no port needs to be open.

Options:
  --server <url>          The studio (or HEALWRIGHT_URL)
  --token <token>         The location's agent token (or HEALWRIGHT_AGENT_TOKEN)
  --max-jobs <n>          Monitor runs at once (default 2)
  --max-concurrency <n>   Iterations at once per run on this machine (default 20); bigger
                          asks are run at this level and the studio shows it
  --network default|public
                          public: refuse private and loopback addresses (default: allow your
                          own network, which is why you put an agent there; cloud metadata is
                          always refused). Or set BROWSER_NETWORK / BROWSER_ALLOWED_HOSTS.
`;

const num = (v: string | undefined, name: string, min: number, max: number, fallback: number) => {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`--${name} must be a whole number from ${min} to ${max}`);
  return n;
};

/** Text table of a stats block. */
export function statsLines(name: string, s: MonitorStats | undefined, extra = ''): string[] {
  if (!s) return [`${name}: no iterations`];
  const p = (x?: { min: number; avg: number; p50: number; p95: number; max: number }) => (x ? `min ${ms(x.min)} · avg ${ms(x.avg)} · p50 ${ms(x.p50)} · p95 ${ms(x.p95)} · max ${ms(x.max)}` : 'n/a');
  return [
    `${name}: ${s.passed}/${s.count} passed (${s.successPct}%)${s.throughput ? ` · ${s.throughput}/s` : ''}${extra}`,
    `  load    ${p(s.load)}`,
    `  finish  ${p(s.finish)}`,
    ...(s.errors ?? []).map((e) => `  ✗ ${e.count}× ${e.message}`),
  ];
}

export async function monitorCmd(argv: string[], io: Io): Promise<number> {
  if (argv[0] === 'list' || argv[0] === 'run') return studioCmd(argv, io);
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      kind: { type: 'string' }, method: { type: 'string' }, header: { type: 'string', multiple: true }, data: { type: 'string' },
      'expect-status': { type: 'string' }, 'expect-text': { type: 'string' }, 'wait-for': { type: 'string' }, 'action-step': { type: 'string' },
      iterations: { type: 'string', short: 'n' }, concurrency: { type: 'string', short: 'c' }, interval: { type: 'string' }, timeout: { type: 'string' },
      'load-p95': { type: 'string' }, 'finish-p95': { type: 'string' }, 'max-failures': { type: 'string' },
      json: { type: 'string' }, quiet: { type: 'boolean', short: 'q' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !positionals.length) { io.out(MONITOR_HELP); return values.help ? 0 : 2; }
  if (positionals.length > 1) throw new ConfigError('Give one URL or one test file');
  const what = positionals[0];
  const file = path.resolve(io.cwd, what);
  const isFile = !/^https?:\/\//i.test(what) && existsSync(file);
  const kind = values.kind ?? (isFile ? 'test' : 'http');
  const load: MonitorLoad = {
    iterations: num(values.iterations, 'iterations', 1, MONITOR_LIMITS.iterations, 10),
    concurrency: num(values.concurrency, 'concurrency', 1, MONITOR_LIMITS.concurrency, 1),
    intervalMs: num(values.interval, 'interval', 0, MONITOR_LIMITS.intervalMs, 0),
    timeoutMs: num(values.timeout, 'timeout', 1000, MONITOR_LIMITS.timeoutMs, 30_000),
  };
  let target: MonitorJob['target'];
  let label: string;
  let names: string[] | undefined;
  if (kind === 'test') {
    if (!isFile) throw new ConfigError(`${what} is not a test file`);
    let test: TestCase;
    try { test = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ConfigError(`${what}: ${(e as Error).message}`); }
    if (!test || !Array.isArray(test.actions)) throw new ConfigError(`${what} is not a healwright test (exported JSON)`);
    const step = values['action-step'] === undefined ? undefined : num(values['action-step'], 'action-step', 1, test.actions.length, 1) - 1;
    target = { kind: 'test', test, ...(step !== undefined ? { actionStep: step } : {}), secrets: Object.fromEntries(Object.entries(io.env).filter(([k, v]) => /^[A-Z][A-Z0-9_]*$/.test(k) && v !== undefined && test.actions.some((a) => JSON.stringify(a).includes(`secret.${k}}`))) as Array<[string, string]>) };
    label = `Test: ${test.name}`;
    names = stepNames(test);
  } else if (kind === 'http' || kind === 'page') {
    if (!/^https?:\/\//i.test(what)) throw new ConfigError(`${what} is not an http(s) address`);
    if (kind === 'http') {
      const method = (values.method ?? 'GET').toUpperCase() as HttpMethod;
      if (!HTTP_METHODS.includes(method)) throw new ConfigError(`--method must be one of ${HTTP_METHODS.join(', ')}`);
      const headers: Record<string, string> = {};
      for (const h of values.header ?? []) { const i = h.indexOf(':'); if (i < 1) throw new ConfigError(`--header wants "Name: value", got "${h}"`); headers[h.slice(0, i).trim()] = h.slice(i + 1).trim(); }
      const expectStatus = values['expect-status']?.split(/[\s,]+/).filter(Boolean).map((x) => num(x, 'expect-status', 100, 599, 200));
      target = { kind: 'http', url: what, method, headers, ...(values.data !== undefined ? { body: values.data } : {}), ...(expectStatus?.length ? { expectStatus } : {}), ...(values['expect-text'] ? { expectText: values['expect-text'] } : {}) };
    } else target = { kind: 'page', url: what, ...(values['wait-for'] ? { waitFor: values['wait-for'] } : {}), ...(values['expect-text'] ? { expectText: values['expect-text'] } : {}) };
    label = targetLabel(target);
  } else throw new ConfigError('--kind must be http, page or test');
  const thresholds: MonitorThresholds = {};
  if (values['load-p95']) thresholds.loadP95Ms = num(values['load-p95'], 'load-p95', 1, 600_000, 0);
  if (values['finish-p95']) thresholds.finishP95Ms = num(values['finish-p95'], 'finish-p95', 1, 600_000, 0);
  if (values['max-failures']) thresholds.maxFailurePct = num(values['max-failures'], 'max-failures', 0, 100, 0);

  io.out(`${label}: ${load.iterations} iterations, ${load.concurrency} at a time`);
  let its;
  try {
    its = await runProbe({ target, load, startAt: Date.now(), variables: {} }, {
      network: browserNetworkFromEnv(io.env),
      onIteration: (it) => { if (!values.quiet) io.out(`  #${String(it.i + 1).padStart(3)} ${it.ok ? '✓' : '✗'} ${it.status ? `${it.status} ` : ''}load ${it.loadMs !== undefined ? ms(it.loadMs) : '-'} · finish ${it.finishMs !== undefined ? ms(it.finishMs) : '-'}${it.error ? ` · ${it.error}` : ''}`); },
    });
  } finally { if (kind !== 'http') await closeBrowser(); }
  const stats = summarize(its, names);
  const broke = breaches(stats, thresholds);
  for (const l of statsLines('Result', stats)) io.out(l);
  for (const s of stats.steps ?? []) io.out(`  step ${s.index + 1}${s.name ? ` ${s.name.slice(0, 60)}` : ''}: avg ${ms(s.avg)} · p95 ${ms(s.p95)}`);
  if (broke.length) io.out(`FAILED: ${broke.join('; ')}`);
  if (values.json) writeFileSync(path.resolve(io.cwd, values.json), JSON.stringify({ target: label, load, thresholds, stats, breaches: broke, iterations: its }, null, 2));
  return broke.length ? 1 : 0;
}

async function studioCmd(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: { server: { type: 'string' }, token: { type: 'string' }, workspace: { type: 'string' }, wait: { type: 'boolean' }, timeout: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { io.out(MONITOR_HELP); return 0; }
  const server = (values.server ?? io.env.HEALWRIGHT_URL ?? '').replace(/\/+$/, '');
  if (!server) throw new ConfigError('Say which studio: --server <url> or HEALWRIGHT_URL');
  const token = values.token ?? io.env.HEALWRIGHT_TOKEN ?? io.env.STUDIO_TOKEN;
  const ws = values.workspace ?? io.env.HEALWRIGHT_WORKSPACE ?? 'default';
  const call = async <T>(method: string, p: string, body?: unknown): Promise<T> => {
    const res = await fetch(server + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => ({})) as T & { error?: string };
    if (!res.ok) throw new ConfigError(`${res.status}: ${json.error ?? res.statusText}${res.status === 401 ? ' (set HEALWRIGHT_TOKEN to an API token from the studio)' : ''}`);
    return json;
  };
  const list = await call<Array<{ id: string; name: string; enabled: boolean; lastRun?: { status: string; at: number; summary?: { loadP95?: number; finishP95?: number } } }>>('GET', `/api/workspaces/${encodeURIComponent(ws)}/monitors`);
  if (positionals[0] === 'list') {
    if (!list.length) io.out('No monitors in this workspace yet.');
    for (const m of list) io.out(`${m.name}  [${m.id}]${m.enabled ? '' : ' (off)'}  ${m.lastRun ? `${m.lastRun.status}${m.lastRun.summary?.finishP95 !== undefined ? `, finish p95 ${ms(m.lastRun.summary.finishP95)}` : ''}` : 'never run'}`);
    return 0;
  }
  const want = positionals[1];
  if (!want) throw new ConfigError('Which monitor? healwright monitor run <name or id>');
  const m = list.find((x) => x.id === want) ?? list.find((x) => x.name === want) ?? list.find((x) => x.name.toLowerCase() === want.toLowerCase());
  if (!m) throw new ConfigError(`No monitor "${want}" in workspace ${ws}`);
  let run = await call<MonitorRun>('POST', `/api/workspaces/${encodeURIComponent(ws)}/monitors/${encodeURIComponent(m.id)}/runs`);
  io.out(`Started ${m.name} in ${run.locations.map((l) => l.locationName).join(', ')} (run ${run.id})`);
  if (!values.wait) return 0;
  const until = Date.now() + num(values.timeout, 'timeout', 1, 24 * 60, 60) * 60_000;
  while (!['passed', 'failed', 'error', 'cancelled'].includes(run.status)) {
    if (Date.now() > until) { io.err('Gave up waiting (--timeout)'); return 2; }
    await new Promise((r) => setTimeout(r, 2000));
    run = await call<MonitorRun>('GET', `/api/workspaces/${encodeURIComponent(ws)}/monitor-runs/${encodeURIComponent(run.id)}`);
  }
  for (const l of run.locations) {
    for (const line of statsLines(`${l.locationName}${l.region ? ` (${l.region})` : ''}`, l.stats, ` · ${l.status}${l.concurrencyUsed ? ` · ran ${l.concurrencyUsed} at a time` : ''}`)) io.out(line);
    if (l.status !== 'passed' && l.reason) io.out(`  ${l.reason}`);
  }
  io.out(`Run ${run.status}`);
  return run.status === 'passed' ? 0 : run.status === 'failed' ? 1 : 2;
}

export async function agentCmd(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args: argv, strict: true,
    options: { server: { type: 'string' }, token: { type: 'string' }, 'max-jobs': { type: 'string' }, 'max-concurrency': { type: 'string' }, network: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { io.out(AGENT_HELP); return 0; }
  const server = values.server ?? io.env.HEALWRIGHT_URL;
  const token = values.token ?? io.env.HEALWRIGHT_AGENT_TOKEN;
  if (!server || !token) { io.err(AGENT_HELP); throw new ConfigError('The agent needs --server and --token (or HEALWRIGHT_URL and HEALWRIGHT_AGENT_TOKEN)'); }
  if (!/^https?:\/\//.test(server)) throw new ConfigError('--server must be an http(s) address');
  if (/^http:/.test(server) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(server)) io.err('Warning: the token goes over plain http; use https for a studio on another machine.');
  const env = { ...io.env, ...(values.network ? { BROWSER_NETWORK: values.network } : {}) };
  const ctl = new AbortController();
  const stop = () => { io.out('Stopping: finishing the current iterations…'); ctl.abort(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await runAgent({
      server, token, network: browserNetworkFromEnv(env), signal: ctl.signal, log: (m) => io.out(`[${new Date().toISOString()}] ${m}`),
      maxJobs: num(values['max-jobs'], 'max-jobs', 1, 50, 2), maxConcurrency: num(values['max-concurrency'], 'max-concurrency', 1, 1000, 20),
    });
    return 0;
  } catch (e) {
    if (e instanceof AgentAuthError) { io.err(`healwright agent: ${e.message}`); return 2; }
    throw e;
  } finally { await closeBrowser(); }
}
