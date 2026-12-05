/**
 * Load test for the studio server. Starts its own studio in a child process
 * (throwaway data folder, team sign-in, localhost only), seeds it, then drives
 * each endpoint family at a fixed concurrency and reports throughput, latency
 * percentiles, errors, server event-loop delay and memory.
 *
 *   npm run load-test                          # default: 10 s per scenario, 32 connections
 *   npm run load-test -- --duration 30 --concurrency 64
 *   npm run load-test -- --only list-tests,insights --json out.json
 *   npm run load-test -- --target http://localhost:3000 --token hwt_...   # an already running studio
 *
 * Only point --target at a studio you own: this script is a load generator.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Server mode: the child process. Reports event-loop delay and memory on request.
// ---------------------------------------------------------------------------
if (process.argv.includes('--serve')) {
  const { startServer } = await import('../src/server/index.js');
  const dataDir = process.env.LOAD_DATA_DIR!;
  const s = await startServer({
    port: 0, dataDir, auth: 'local', ai: null, maxExecutions: Number(process.env.LOAD_MAX_EXECUTIONS ?? 2),
    rateLimit: process.env.LOAD_RATE_LIMIT === 'on' ? undefined : false, integrations: false,
  });
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  process.on('message', (m: { t: string }) => {
    if (m.t === 'stats') {
      const mem = process.memoryUsage();
      process.send!({ t: 'stats', loopP50: h.percentile(50) / 1e6, loopP99: h.percentile(99) / 1e6, loopMax: h.max / 1e6, rssMb: mem.rss / 1048576, heapMb: mem.heapUsed / 1048576 });
      h.reset();
    } else if (m.t === 'stop') { void s.close().then(() => process.exit(0)); }
  });
  process.send!({ t: 'ready', port: s.port });
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------
const arg = (name: string, d?: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : d; };
const DURATION_S = Number(arg('duration', '10'));
const CONCURRENCY = Number(arg('concurrency', '32'));
const ONLY = arg('only')?.split(',');
const JSON_OUT = arg('json');
const SEED_TESTS = Number(arg('tests', '300'));
const SEED_BATCHES = Number(arg('batches', '200'));

const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
let BASE = '';
let TOKEN = '';
const ADMIN = { email: 'load@example.com', password: 'load-test-password-1' };

interface Res { status: number; body: string; ms: number }
function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const t0 = performance.now();
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve) => {
    const req = http.request(BASE + p, {
      method, agent,
      headers: { ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {}), ...headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), ms: performance.now() - t0 }));
      res.on('error', () => resolve({ status: -1, body: '', ms: performance.now() - t0 }));
    });
    req.on('error', () => resolve({ status: -1, body: '', ms: performance.now() - t0 }));
    if (data) req.write(data);
    req.end();
  });
}
const json = async (method: string, p: string, body?: unknown, headers?: Record<string, string>) => {
  const r = await call(method, p, body, headers);
  if (r.status >= 400 || r.status < 0) throw new Error(`${method} ${p} -> ${r.status} ${r.body.slice(0, 200)}`);
  return JSON.parse(r.body);
};

let child: ChildProcess | undefined;
const stats = () => new Promise<Record<string, number> | undefined>((resolve) => {
  if (!child) return resolve(undefined);
  const on = (m: { t: string }) => { if (m.t === 'stats') { child!.off('message', on); resolve(m as never); } };
  child.on('message', on);
  child.send({ t: 'stats' });
});

async function startChild(extraEnv: Record<string, string> = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'healwright-load-'));
  const c = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--serve'], {
    cwd: ROOT, env: { ...process.env, LOAD_DATA_DIR: dataDir, BROWSER_NETWORK: 'default', ...extraEnv }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    c.on('message', (m: { t: string; port: number }) => { if (m.t === 'ready') resolve(m.port); });
    c.on('exit', (code) => reject(new Error(`studio exited (${code})`)));
  });
  return { c, port, dataDir };
}
async function stopChild(c: ChildProcess, dataDir: string) {
  c.send({ t: 'stop' });
  await new Promise((r) => c.once('exit', r));
  rmSync(dataDir, { recursive: true, force: true });
}

// --- seeding -----------------------------------------------------------------
const step = (i: number, type: string, extra: object) => ({ id: `s${i}`, type, timestamp: 0, pageAlias: 'page', metadata: { url: '' }, ...extra });
const sel = (strategy: string, value: string, extra: object = {}) => ({ tagName: 'INPUT', selectors: [{ strategy, value, score: 80, ...extra }] });
function loginTest(name: string, base: string) {
  return {
    name, variables: { user: 'test-user' }, viewport: { width: 1280, height: 800 },
    actions: [
      step(0, 'navigate', { url: `${base}/fixtures/login.html` }),
      step(1, 'fill', { target: sel('label', 'Username'), value: '${user}' }),
      step(2, 'fill', { target: sel('label', 'Password'), value: 's3cret!' }),
      step(3, 'click', { target: { tagName: 'BUTTON', selectors: [{ strategy: 'role', value: 'button', score: 90, options: { name: 'Login' } }] } }),
      step(4, 'assert', { assertion: { kind: 'url', expected: 'dashboard', regex: true } }),
    ],
  };
}
let batchSeq = 0;
function report(tests: Array<{ id: string; name: string }>) {
  const startedAt = Date.now() - 60_000 * (batchSeq + 1);
  batchSeq++;
  return {
    tool: 'healwright', version: 1, tenant: 'default', startedAt, finishedAt: startedAt + 30_000,
    ci: { provider: 'github-actions', commit: (0x1000000 + batchSeq).toString(16), branch: 'main', runId: `load-${process.pid}-${batchSeq}-${Math.random()}` },
    options: { workers: 2, retries: 1, aiHealing: 'off', failOnFlaky: false },
    totals: { total: tests.length, passed: tests.length, failed: 0, flaky: 0, skipped: 0, healedSteps: 0 },
    tests: tests.map((t, i) => {
      const outcome = i % 17 === 0 ? 'failed' : i % 11 === 0 ? 'flaky' : 'passed';
      return {
        testId: t.id, name: t.name, projectId: 'default', source: 'server', outcome, durationMs: 1500, stepNames: ['Open', 'Type', 'Type', 'Click', 'Assert'], healedSteps: 0, healProposals: [],
        attempts: [{ id: `e${batchSeq}-${i}`, testId: t.id, status: outcome === 'failed' ? 'failed' : 'passed', startedAt, finishedAt: startedAt + 1500, options: {}, steps: [0, 1, 2, 3, 4].map((k) => ({ actionId: `s${k}`, index: k, status: outcome === 'failed' && k === 3 ? 'failed' : 'passed', durationMs: 300 })) }],
      };
    }),
  };
}

// --- scenario runner -----------------------------------------------------------
interface Result {
  name: string; requests: number; rps: number; errors: number; statuses: Record<string, number>;
  p50: number; p90: number; p99: number; max: number; server?: Record<string, number>;
}
const pct = (s: number[], p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0);
const round = (n: number) => Math.round(n * 10) / 10;

async function scenario(name: string, fn: (i: number) => Promise<Res>, opts: { concurrency?: number; durationS?: number; ok?: (r: Res) => boolean } = {}): Promise<Result | undefined> {
  if (ONLY && !ONLY.includes(name)) return undefined;
  const conc = opts.concurrency ?? CONCURRENCY;
  const until = performance.now() + (opts.durationS ?? DURATION_S) * 1000;
  const lat: number[] = [];
  const statuses: Record<string, number> = {};
  let errors = 0, n = 0;
  await stats(); // reset the server's event-loop histogram
  const t0 = performance.now();
  await Promise.all(Array.from({ length: conc }, async () => {
    while (performance.now() < until) {
      const r = await fn(n++);
      lat.push(r.ms);
      statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      if (!(opts.ok ? opts.ok(r) : r.status >= 200 && r.status < 300)) errors++;
    }
  }));
  const secs = (performance.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  const server = await stats();
  const res: Result = {
    name, requests: lat.length, rps: round(lat.length / secs), errors, statuses,
    p50: round(pct(lat, 50)), p90: round(pct(lat, 90)), p99: round(pct(lat, 99)), max: round(lat[lat.length - 1] ?? 0),
    server: server && Object.fromEntries(Object.entries(server).filter(([k]) => k !== 't').map(([k, v]) => [k, round(v)])),
  };
  const s = res.server;
  console.log(`${name.padEnd(16)} ${String(res.rps).padStart(8)} req/s  p50 ${String(res.p50).padStart(7)} ms  p90 ${String(res.p90).padStart(7)} ms  p99 ${String(res.p99).padStart(7)} ms  errors ${res.errors}/${res.requests}` + (s ? `  | loop p99 ${s.loopP99} ms max ${s.loopMax} ms, rss ${s.rssMb} MB` : ''));
  return res;
}

// --- main ----------------------------------------------------------------------------
const results: Result[] = [];
const notes: string[] = [];
const target = arg('target');
let dataDir = '';
if (target) {
  BASE = target.replace(/\/$/, '');
  TOKEN = arg('token') ?? '';
} else {
  const s = await startChild();
  child = s.c; dataDir = s.dataDir;
  BASE = `http://127.0.0.1:${s.port}`;
  // First admin (from this machine), then a personal API token like CI uses.
  await json('POST', '/api/auth/setup', { name: 'Load', ...ADMIN });
  const login = await new Promise<string>((resolve) => {
    const data = JSON.stringify(ADMIN);
    const req = http.request(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(data.length) } }, (res) => {
      res.resume(); resolve(String(res.headers['set-cookie']?.[0] ?? '').split(';')[0]);
    });
    req.end(data);
  });
  TOKEN = (await json('POST', '/api/auth/tokens', { name: 'load test' }, { cookie: login, authorization: '' })).token;
}

console.log(`healwright load test against ${BASE}: ${DURATION_S}s per scenario, ${CONCURRENCY} connections\n`);
console.log(`Seeding ${SEED_TESTS} tests and ${SEED_BATCHES} CI uploads...`);
const seedT0 = performance.now();
const tests: Array<{ id: string; name: string }> = [];
for (let i = 0; i < SEED_TESTS; i++) tests.push(await json('POST', '/api/tests', loginTest(`Sign in ${i}`, BASE)));
const sample = tests.slice(0, 25);
for (let i = 0; i < SEED_BATCHES; i++) await json('POST', '/api/workspaces/default/runs', report(sample));
console.log(`Seeded in ${round((performance.now() - seedT0) / 1000)} s (${SEED_BATCHES * sample.length} run records)\n`);

const pick = (i: number) => tests[i % tests.length].id;
const push = (r?: Result) => { if (r) results.push(r); };
push(await scenario('health', () => call('GET', '/api/status')));
push(await scenario('auth-me', () => call('GET', '/api/auth/me')));
push(await scenario('list-tests', () => call('GET', '/api/tests')));
push(await scenario('get-test', (i) => call('GET', `/api/tests/${pick(i)}`)));
push(await scenario('export-spec', (i) => call('GET', `/api/tests/${pick(i)}/export`)));
push(await scenario('insights', () => call('GET', '/api/workspaces/default/insights?days=30')));
push(await scenario('run-history', () => call('GET', '/api/workspaces/default/runs?limit=200')));
push(await scenario('autosave', (i) => call('PUT', `/api/tests/${pick(i)}`, { name: `Sign in ${i % tests.length}`, variables: { user: `u${i}` } })));
push(await scenario('ci-upload', () => call('POST', '/api/workspaces/default/runs', report(sample)), { concurrency: Math.min(CONCURRENCY, 8) }));
// Password sign-in is deliberately slow (scrypt); fewer connections is the realistic case.
push(await scenario('login', () => call('POST', '/api/auth/login', ADMIN, { authorization: '' }), { concurrency: Math.min(CONCURRENCY, 8) }));

// WebSocket fan-out: N studio tabs watching while autosave broadcasts every change.
if (!ONLY || ONLY.includes('ws-fanout')) {
  const N = 100;
  const sockets: WebSocket[] = [];
  let received = 0;
  for (let i = 0; i < N; i++) {
    const ws = new WebSocket(BASE.replace(/^http/, 'ws') + `/ws?token=${encodeURIComponent(TOKEN)}`);
    ws.on('message', () => { received++; });
    ws.on('error', () => {});
    sockets.push(ws);
  }
  await new Promise((r) => setTimeout(r, 1000));
  const open = sockets.filter((w) => w.readyState === WebSocket.OPEN).length;
  received = 0;
  // Comments are pushed to every socket that can see the workspace.
  const r = await scenario('ws-fanout', (i) => call('POST', `/api/tests/${pick(i)}/comments`, { body: `Looks flaky on run ${i}` }), { concurrency: 8 });
  await new Promise((res) => setTimeout(res, 500));
  if (r) {
    (r as Result & { sockets?: number; delivered?: number }).sockets = open;
    (r as Result & { delivered?: number }).delivered = received;
    notes.push(`ws-fanout: ${open}/${N} sockets open, ${received} messages delivered for ${r.requests} saves (${round(received / Math.max(1, r.requests))} per save)`);
    push(r);
  }
  for (const w of sockets) w.terminate();
}

// Browser replays: each one is a real Chromium context. The server runs at most maxExecutions at once.
if (!ONLY || ONLY.includes('replay')) {
  // A fresh copy: the autosave scenario above rewrote the seeded tests' data.
  const runTest = (await json('POST', '/api/tests', loginTest('Replay under load', BASE))).id;
  const n = 12;
  const accepted: string[] = [];
  let refused = 0;
  const t0 = performance.now();
  const started = await Promise.all(Array.from({ length: n }, () => call('POST', `/api/tests/${runTest}/run`, { options: { screenshots: 'off' } })));
  for (const r of started) { if (r.status === 200) accepted.push(JSON.parse(r.body).executionId); else refused++; }
  const durations: number[] = [];
  for (const id of accepted) {
    for (;;) {
      const e = JSON.parse((await call('GET', `/api/executions/${id}`)).body);
      if (e.status !== 'running' && e.status !== 'queued') { durations.push((e.finishedAt ?? Date.now()) - e.startedAt); if (e.status !== 'passed') notes.push(`replay ${id}: ${e.status} ${e.steps?.find((s: { error?: string }) => s.error)?.error ?? ''}`); break; }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const wall = performance.now() - t0;
  durations.sort((a, b) => a - b);
  notes.push(`replay: ${n} runs requested at once, ${accepted.length} accepted, ${refused} refused with "capacity reached" (maxExecutions); accepted runs took p50 ${pct(durations, 50)} ms, max ${durations[durations.length - 1] ?? 0} ms; wall ${round(wall)} ms`);
  // Sustained: one run at a time per slot, as a CI runner using the server would.
  const slots = 2;
  let done = 0;
  const until = performance.now() + DURATION_S * 1000;
  const runLat: number[] = [];
  await Promise.all(Array.from({ length: slots }, async () => {
    while (performance.now() < until) {
      const r = await call('POST', `/api/tests/${runTest}/run`, { options: { screenshots: 'off' } });
      if (r.status !== 200) { await new Promise((res) => setTimeout(res, 50)); continue; }
      const id = JSON.parse(r.body).executionId;
      for (;;) {
        const e = JSON.parse((await call('GET', `/api/executions/${id}`)).body);
        if (e.status !== 'running' && e.status !== 'queued') { runLat.push(e.finishedAt - e.startedAt); done++; break; }
        await new Promise((res) => setTimeout(res, 50));
      }
    }
  }));
  runLat.sort((a, b) => a - b);
  notes.push(`replay sustained: ${done} five-step runs in ${DURATION_S}s with 2 slots = ${round(done / DURATION_S * 60)} runs/min; p50 ${pct(runLat, 50)} ms, p90 ${pct(runLat, 90)} ms`);
  const s = await stats();
  if (s) notes.push(`server after replays: rss ${round(s.rssMb)} MB`);
}

// Rate limiter: with default limits on, one client flooding gets 429s instead of the server slowing down for everyone.
if (!target && (!ONLY || ONLY.includes('rate-limit'))) {
  await stopChild(child!, dataDir);
  const s = await startChild({ LOAD_RATE_LIMIT: 'on' });
  child = s.c; dataDir = s.dataDir;
  BASE = `http://127.0.0.1:${s.port}`;
  TOKEN = '';
  await call('POST', '/api/auth/setup', { name: 'Load', ...ADMIN });
  const r = await scenario('rate-limited', () => call('GET', '/api/auth/me'), { durationS: 5, ok: (x) => x.status === 200 || x.status === 429 });
  if (r) { notes.push(`rate limit on: ${r.statuses['200'] ?? 0} served, ${r.statuses['429'] ?? 0} refused with 429 over 5 s (default: burst 300, 10 req/s per client)`); push(r); }
  const logins = await scenario('login-limited', () => call('POST', '/api/auth/login', { email: ADMIN.email, password: 'wrong-password-123' }), { durationS: 5, concurrency: 4, ok: (x) => x.status === 401 || x.status === 429 });
  if (logins) { notes.push(`password guessing: ${logins.statuses['401'] ?? 0} attempts checked, ${logins.statuses['429'] ?? 0} refused with 429 in 5 s`); push(logins); }
}

console.log('');
for (const n of notes) console.log('- ' + n);
if (child) await stopChild(child, dataDir);
if (JSON_OUT) {
  const meta = { at: new Date().toISOString(), node: process.version, cpus: os.cpus().length, cpu: os.cpus()[0]?.model, durationS: DURATION_S, concurrency: CONCURRENCY, seededTests: SEED_TESTS, seededBatches: SEED_BATCHES };
  writeFileSync(JSON_OUT, JSON.stringify({ meta, results, notes }, null, 2));
  console.log(`\nWrote ${JSON_OUT}`);
}
agent.destroy();
process.exit(0);
