/**
 * Synthetic monitoring: one action run N times, from several locations at the
 * same moment, with status, load and finish times and stats per location.
 *
 * Unit tests for the stats; the probe against a local server (HTTP timings,
 * concurrency, timeouts, checks, the network policy); then the API end to end
 * with the studio as one location and real agents (runAgent, in process) as
 * others: shared start time, agent capacity, tokens, offline agents,
 * thresholds, alerts, schedules, recorded tests, and the CLI.
 */
import { test, expect } from '@playwright/test';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { percentile, percentiles, summarize, breaches } from '../src/monitor/stats.js';
import { runProbe } from '../src/monitor/probe.js';
import { runAgent } from '../src/monitor/agent.js';
import { MonitorService } from '../src/monitor/service.js';
import { JsonFileStore } from '../src/store/Store.js';
import { main } from '../src/cli/main.js';
import type { MonitorIteration, MonitorRun } from '../src/monitor/types.js';
import { TMP, type Server } from './helpers.js';

// --- a target with knobs ------------------------------------------------------------------------

class Target {
  server!: HttpServer;
  port = 0;
  hits: Array<{ path: string; at: number; headers: IncomingMessage['headers']; body: string }> = [];
  delayMs = 0;
  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        this.hits.push({ path: req.url!, at: Date.now(), headers: req.headers, body: Buffer.concat(chunks).toString() });
        const u = new URL(req.url!, 'http://x');
        const wait = Number(u.searchParams.get('delay') ?? this.delayMs);
        setTimeout(() => {
          if (u.pathname === '/fail') { res.writeHead(503); res.end('down'); return; }
          if (u.pathname === '/redirect') { res.writeHead(302, { location: '/ok' }); res.end(); return; }
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body><h1 id="ready">All good</h1></body></html>');
        }, wait);
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }
  url(p: string) { return `http://127.0.0.1:${this.port}${p}`; }
  close() { return new Promise((r) => this.server.close(r)); }
}

class Client {
  constructor(private base: string, private token?: string) {}
  async req(method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(this.base + p, { method, headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json: json as any };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, b: unknown = {}) { return this.req('POST', p, b); }
  patch(p: string, b: unknown) { return this.req('PATCH', p, b); }
  del(p: string) { return this.req('DELETE', p); }
}

const W = '/api/workspaces/default';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitRun(c: Client, id: string, ms = 60_000): Promise<MonitorRun> {
  const until = Date.now() + ms;
  for (;;) {
    const r = (await c.get(`${W}/monitor-runs/${id}`)).json as MonitorRun;
    if (['passed', 'failed', 'error', 'cancelled'].includes(r.status)) return r;
    if (Date.now() > until) throw new Error(`run still ${r.status}: ${JSON.stringify(r.locations.map((l) => [l.locationName, l.status]))}`);
    await sleep(100);
  }
}

// --- stats --------------------------------------------------------------------------------------

test.describe('stats', () => {
  test('nearest-rank percentiles, min/avg/max, and only passed iterations count for speed', () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 50)).toBe(50);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 99)).toBe(99);
    expect(percentile([7], 95)).toBe(7);
    expect(percentiles([3, 1, 2])).toEqual({ min: 1, avg: 2, p50: 2, p95: 3, p99: 3, max: 3 });
    const its: MonitorIteration[] = [
      { i: 0, ok: true, startedAt: 0, loadMs: 10, finishMs: 100 },
      { i: 1, ok: true, startedAt: 100, loadMs: 20, finishMs: 200 },
      { i: 2, ok: false, startedAt: 200, finishMs: 9000, error: 'HTTP 503' },
      { i: 3, ok: false, startedAt: 300, finishMs: 5, error: 'HTTP 503\nmore' },
    ];
    const s = summarize(its);
    expect(s).toMatchObject({ count: 4, passed: 2, failed: 2, successPct: 50 });
    expect(s.finish).toMatchObject({ min: 100, max: 200 });
    expect(s.errors).toEqual([{ message: 'HTTP 503', count: 2 }]);
    expect(breaches(s, {})).toEqual(['2 of 4 iterations failed']);
    expect(breaches(s, { maxFailurePct: 50 })).toEqual([]);
    expect(breaches(s, { maxFailurePct: 50, finishP95Ms: 150, loadP95Ms: 50 })).toEqual(['Finish p95 200 ms is over the 150 ms budget']);
  });
});

// --- probe -----------------------------------------------------------------------------------------

test.describe('probe', () => {
  let t: Target;
  test.beforeAll(async () => { t = await new Target().start(); });
  test.afterAll(async () => { await t.close(); });

  test('HTTP: times every iteration, runs N at a time, checks status and text', async () => {
    t.hits = [];
    const load = { iterations: 10, concurrency: 5, intervalMs: 0, timeoutMs: 5000 };
    const t0 = Date.now();
    const its = await runProbe({ target: { kind: 'http', url: t.url('/ok?delay=200'), headers: { 'x-check': 'yes' }, expectText: 'All good' }, load, startAt: Date.now() });
    const took = Date.now() - t0;
    expect(its.map((x) => x.i)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(its.every((x) => x.ok && x.status === 200)).toBe(true);
    // 5 at a time: two waves of ~200 ms, not ten.
    expect(took).toBeLessThan(1500);
    expect(took).toBeGreaterThanOrEqual(390);
    for (const x of its) {
      expect(x.loadMs!).toBeGreaterThanOrEqual(195);
      expect(x.finishMs!).toBeGreaterThanOrEqual(x.loadMs!);
      expect(x.timings?.connectMs).toBeDefined();
      expect(x.timings?.bytes).toBeGreaterThan(10);
    }
    expect(t.hits[0].headers['x-check']).toBe('yes');
    expect(t.hits[0].headers['user-agent']).toMatch(/healwright-monitor/);

    const bad = await runProbe({ target: { kind: 'http', url: t.url('/fail') }, load: { ...load, iterations: 2 }, startAt: Date.now() });
    expect(bad.every((x) => !x.ok && x.status === 503 && /HTTP 503/.test(x.error!))).toBe(true);
    const want = await runProbe({ target: { kind: 'http', url: t.url('/fail'), expectStatus: [503] }, load: { ...load, iterations: 1 }, startAt: Date.now() });
    expect(want[0].ok).toBe(true);
    const text = await runProbe({ target: { kind: 'http', url: t.url('/ok'), expectText: 'nope' }, load: { ...load, iterations: 1 }, startAt: Date.now() });
    expect(text[0].error).toMatch(/does not contain "nope"/);
    const redirect = await runProbe({ target: { kind: 'http', url: t.url('/redirect') }, load: { ...load, iterations: 1 }, startAt: Date.now() });
    expect(redirect[0]).toMatchObject({ ok: true, status: 200 });
  });

  test('a slow iteration fails at its time limit; a pause spaces iterations out; start waits for startAt', async () => {
    const slow = await runProbe({ target: { kind: 'http', url: t.url('/ok?delay=3000') }, load: { iterations: 1, concurrency: 1, intervalMs: 0, timeoutMs: 1000 }, startAt: Date.now() });
    expect(slow[0].ok).toBe(false);
    expect(slow[0].error).toMatch(/1000 ms/);
    expect(slow[0].finishMs!).toBeLessThan(2500);
    const startAt = Date.now() + 400;
    const spaced = await runProbe({ target: { kind: 'http', url: t.url('/ok') }, load: { iterations: 3, concurrency: 1, intervalMs: 150, timeoutMs: 5000 }, startAt });
    expect(spaced[0].startedAt).toBeGreaterThanOrEqual(startAt - 5);
    expect(spaced[1].startedAt - spaced[0].startedAt).toBeGreaterThanOrEqual(140);
    expect(spaced[2].startedAt - spaced[1].startedAt).toBeGreaterThanOrEqual(140);
  });

  test('network policy: "public" refuses private and loopback targets; metadata is always refused', async () => {
    const load = { iterations: 1, concurrency: 1, intervalMs: 0, timeoutMs: 3000 };
    const pub = await runProbe({ target: { kind: 'http', url: t.url('/ok') }, load, startAt: Date.now() }, { network: { mode: 'public' } });
    expect(pub[0].ok).toBe(false);
    expect(pub[0].error).toMatch(/private address/);
    const byName = await runProbe({ target: { kind: 'http', url: `http://localhost:${t.port}/ok` }, load, startAt: Date.now() }, { network: { mode: 'public' } });
    expect(byName[0].error).toMatch(/on this server|private/);
    const allowed = await runProbe({ target: { kind: 'http', url: t.url('/ok') }, load, startAt: Date.now() }, { network: { mode: 'public', allowedHosts: ['127.0.0.1'] } });
    expect(allowed[0].ok).toBe(true);
    const meta = await runProbe({ target: { kind: 'http', url: 'http://169.254.169.254/latest/meta-data/' }, load, startAt: Date.now() });
    expect(meta[0].error).toMatch(/metadata/);
  });

  test('page: a fresh browser each time, load event and finish when the element shows', async () => {
    const its = await runProbe({ target: { kind: 'page', url: t.url('/ok?delay=50'), waitFor: '#ready', expectText: 'All good' }, load: { iterations: 3, concurrency: 2, intervalMs: 0, timeoutMs: 15_000 }, startAt: Date.now() });
    expect(its.every((x) => x.ok && x.status === 200)).toBe(true);
    for (const x of its) {
      expect(x.loadMs!).toBeGreaterThan(40);
      expect(x.finishMs!).toBeGreaterThanOrEqual(x.loadMs! - 5);
      expect(x.timings?.ttfbMs).toBeGreaterThan(40);
    }
    const missing = await runProbe({ target: { kind: 'page', url: t.url('/ok'), expectText: 'Checkout' }, load: { iterations: 1, concurrency: 1, intervalMs: 0, timeoutMs: 15_000 }, startAt: Date.now() });
    expect(missing[0].error).toMatch(/does not show "Checkout"/);
  });
});

// --- API, agents, alerts ------------------------------------------------------------------------------

test.describe('studio and agents', () => {
  test.describe.configure({ mode: 'serial' });
  let t: Target;
  let hook: Target;
  let server: Server;
  let base: string;
  let c: Client;
  const stops: AbortController[] = [];
  const agent = (token: string, extra: Partial<Parameters<typeof runAgent>[0]> = {}) => {
    const ctl = new AbortController();
    stops.push(ctl);
    const done = runAgent({ server: base, token, signal: ctl.signal, log: () => {}, pollMs: 2000, retryDelaysMs: [100], ...extra });
    return { ctl, done };
  };

  test.beforeAll(async () => {
    t = await new Target().start();
    hook = await new Target().start();
    const dataDir = path.join(TMP, 'data-monitor');
    rmSync(dataDir, { recursive: true, force: true });
    const cfg: ServerConfig = {
      port: 0, dataDir, ai: null, grid: false,
      monitors: { tickMs: 0, startLeadMs: 300, pickupTimeoutMs: 1500, pollMs: 2000 },
      integrations: { allowedHosts: [`127.0.0.1:${hook.port}`], retryDelaysMs: [10], publicUrl: 'https://studio.example.com' },
    };
    server = await startServer(cfg);
    base = `http://127.0.0.1:${server.port}`;
    c = new Client(base);
  });
  test.afterAll(async () => {
    for (const s of stops) s.abort();
    await server?.close();
    await t?.close();
    await hook?.close();
  });

  test('the studio and two agents run the same check at the same moment', async () => {
    const info = await c.get('/api/monitors/info');
    expect(info.json).toMatchObject({ local: true, limits: { iterations: 1000, concurrency: 20 } });
    const fra = await c.post(`${W}/monitor-locations`, { name: 'Frankfurt', region: 'eu-central-1' });
    expect(fra.status, JSON.stringify(fra.json)).toBe(200);
    expect(fra.json.token).toMatch(/^hwa_/);
    expect(fra.json.location.tokenHash).toBeUndefined();
    const sgp = await c.post(`${W}/monitor-locations`, { name: 'Singapore' });
    expect((await c.post(`${W}/monitor-locations`, { name: 'frankfurt' })).json.error).toMatch(/already a location/);
    // The token is never shown again.
    const list = await c.get(`${W}/monitor-locations`);
    expect(JSON.stringify(list.json)).not.toContain(fra.json.token);
    expect(list.json.map((l: any) => l.name)).toEqual(['Studio', 'Frankfurt', 'Singapore']);
    expect(list.json[1].online).toBe(false);

    agent(fra.json.token, { maxConcurrency: 2 });
    agent(sgp.json.token);
    await expect.poll(async () => (await c.get(`${W}/monitor-locations`)).json.filter((l: any) => l.online).length).toBe(3);
    const locs = (await c.get(`${W}/monitor-locations`)).json;
    expect(locs[1]).toMatchObject({ maxConcurrency: 2, agent: { browser: true } });

    const m = await c.post(`${W}/monitors`, {
      name: 'Health from everywhere', target: { kind: 'http', url: t.url('/ok?delay=50'), expectStatus: [200] },
      load: { iterations: 12, concurrency: 4 }, thresholds: { finishP95Ms: 5000 }, locations: locs.map((l: any) => l.id),
    });
    expect(m.status, JSON.stringify(m.json)).toBe(200);
    t.hits = [];
    const run = await c.post(`${W}/monitors/${m.json.id}/runs`);
    expect(run.status, JSON.stringify(run.json)).toBe(200);
    expect((await c.post(`${W}/monitors/${m.json.id}/runs`)).status).toBe(409); // one at a time
    const done = await waitRun(c, run.json.id);
    expect(done.status, done.reason).toBe('passed');
    expect(done.locations.map((l) => [l.locationName, l.status, l.iterations.length])).toEqual([['Studio', 'passed', 12], ['Frankfurt', 'passed', 12], ['Singapore', 'passed', 12]]);
    expect(t.hits.length).toBe(36);
    // Everyone began at the shared start time (same clock here, so within scheduling noise).
    for (const l of done.locations) {
      const first = Math.min(...l.iterations.map((x) => x.startedAt));
      expect(Math.abs(first - done.startAt)).toBeLessThan(250);
      expect(l.stats!.finish!.p95).toBeGreaterThanOrEqual(50);
      expect(l.stats!.count).toBe(12);
    }
    // Frankfurt's agent said it runs at most 2 at once: the job was cut down and the run says so.
    expect(done.locations[1].concurrencyUsed).toBe(2);
    expect(done.locations[0].concurrencyUsed).toBeUndefined();
    expect(done.stats).toMatchObject({ count: 36, passed: 36 });
    const mon = (await c.get(`${W}/monitors/${m.json.id}`)).json;
    expect(mon.lastRun).toMatchObject({ id: run.json.id, status: 'passed', summary: { count: 36, failed: 0 } });
    // Lists leave iterations out.
    const runs = (await c.get(`${W}/monitor-runs?monitorId=${m.json.id}`)).json;
    expect(runs[0].locations[0].iterations).toBeUndefined();
    expect(runs[0].locations[0].done).toBe(12);
  });

  test('agent tokens: unknown tokens are refused, an agent only reaches its own jobs, a new token cuts the old one off', async () => {
    const anon = new Client(base);
    expect((await anon.req('POST', '/api/monitor-agent/poll', {}, { authorization: 'Bearer hwa_nope' })).status).toBe(401);
    expect((await anon.req('POST', '/api/monitor-agent/poll', {})).status).toBe(401);
    // A user's sign-in is not an agent token.
    expect((await anon.req('POST', '/api/monitor-agent/jobs/mjob-x/result', { iterations: [] }, { authorization: 'Bearer some-user-token' })).status).toBe(401);
    const a = await c.post(`${W}/monitor-locations`, { name: 'Lonely' });
    const b = await c.post(`${W}/monitor-locations`, { name: 'Nosy' });
    const m = await c.post(`${W}/monitors`, { name: 'Only Lonely', target: { kind: 'http', url: t.url('/ok') }, load: { iterations: 2 }, locations: [a.json.location.id] });
    const run = await c.post(`${W}/monitors/${m.json.id}/runs`);
    const asA = new Client(base, a.json.token);
    const asB = new Client(base, b.json.token);
    expect((await asB.post('/api/monitor-agent/poll', { waitMs: 0 })).json.job).toBeNull();
    const job = (await asA.post('/api/monitor-agent/poll', { waitMs: 0 })).json.job;
    expect(job).toMatchObject({ runId: run.json.id, target: { kind: 'http' }, load: { iterations: 2 } });
    expect((await asB.post(`/api/monitor-agent/jobs/${job.jobId}/result`, { iterations: [] })).status).toBe(410);
    // Junk from an agent is cleaned before it is stored.
    const r = await asA.post(`/api/monitor-agent/jobs/${job.jobId}/result`, { iterations: [
      { i: 0, ok: true, startedAt: Date.now(), loadMs: 5, finishMs: 9, error: 7, timings: { dnsMs: -1, bytes: 10 } },
      { i: 1, ok: 'yes', startedAt: Date.now(), loadMs: 'x', finishMs: 1e12 },
      { i: 99, ok: true }, null, 'x',
    ] });
    expect(r.status).toBe(200);
    const done = await waitRun(c, run.json.id);
    expect(done.locations[0].iterations).toHaveLength(2);
    expect(done.locations[0].iterations[0]).toMatchObject({ ok: true, loadMs: 5, finishMs: 9, timings: { bytes: 10 } });
    expect(done.locations[0].iterations[0].timings!.dnsMs).toBeUndefined();
    expect(done.locations[0].iterations[1]).toMatchObject({ ok: false });
    expect(done.status).toBe('failed');
    const rotated = await c.post(`${W}/monitor-locations/${a.json.location.id}/token`);
    expect((await asA.post('/api/monitor-agent/poll', { waitMs: 0 })).status).toBe(401);
    expect((await new Client(base, rotated.json.token).post('/api/monitor-agent/poll', { waitMs: 0 })).status).toBe(200);
  });

  test('an agent that is not running is reported, and the other locations still count', async () => {
    const ghost = await c.post(`${W}/monitor-locations`, { name: 'Sydney' });
    const m = await c.post(`${W}/monitors`, { name: 'With a ghost', target: { kind: 'http', url: t.url('/ok') }, load: { iterations: 3 }, locations: ['local', ghost.json.location.id] });
    const run = await c.post(`${W}/monitors/${m.json.id}/runs`);
    await sleep(2200);
    server.monitors!.tick(); // the scheduler tick gives up on it (pickup timeout 1.5 s in this config)
    const done = await waitRun(c, run.json.id);
    expect(done.status).toBe('error');
    expect(done.locations[0].status).toBe('passed');
    expect(done.locations[1]).toMatchObject({ status: 'error' });
    expect(done.locations[1].reason).toMatch(/did not pick up the job/);
    expect(done.reason).toMatch(/Sydney/);
  });

  test('budgets fail the run, alerts go out on failure and on recovery, and a run can be stopped', async () => {
    const hookId = (await c.post(`${W}/integrations`, { kind: 'webhook', name: 'Ops', events: ['monitor.run'], secrets: { url: hook.url('/monitor') } })).json.id;
    expect(hookId).toBeTruthy();
    const m = await c.post(`${W}/monitors`, {
      name: 'Slow API', target: { kind: 'http', url: t.url('/ok?delay=120') }, load: { iterations: 4, concurrency: 2 },
      thresholds: { loadP95Ms: 50 }, locations: ['local'], notify: [{ integrationId: hookId, when: 'failure' }],
    });
    expect(m.status, JSON.stringify(m.json)).toBe(200);
    hook.hits = [];
    const r1 = await waitRun(c, (await c.post(`${W}/monitors/${m.json.id}/runs`)).json.id);
    expect(r1.status).toBe('failed');
    // The page takes at least 120 ms; how much longer depends on the machine.
    const p95 = /^Load p95 (\d+) ms is over the 50 ms budget/.exec(r1.locations[0].breaches![0])?.[1];
    expect(Number(p95)).toBeGreaterThanOrEqual(110);
    await expect.poll(() => hook.hits.length).toBe(1);
    const sent = JSON.parse(hook.hits[0].body);
    expect(sent.kind).toBe('monitor.run');
    expect(sent.title).toMatch(/Slow API failed in Studio/);
    expect(sent.monitor).toMatchObject({ status: 'failed', iterations: 4, locations: [{ name: 'Studio (This server)', status: 'failed', passed: 4, count: 4 }] });
    expect(sent.links.monitorRun).toBe(`https://studio.example.com/#/monitors?run=${r1.id}`);
    // Fixed: a "failure" destination also hears that it is healthy again, then nothing while it stays green.
    await c.patch(`${W}/monitors/${m.json.id}`, { thresholds: { loadP95Ms: 2000 } });
    const r2 = await waitRun(c, (await c.post(`${W}/monitors/${m.json.id}/runs`)).json.id);
    expect(r2.status).toBe('passed');
    await expect.poll(() => hook.hits.length).toBe(2);
    expect(JSON.parse(hook.hits[1].body).title).toMatch(/healthy again/);
    await waitRun(c, (await c.post(`${W}/monitors/${m.json.id}/runs`)).json.id);
    await sleep(300);
    expect(hook.hits.length).toBe(2);

    // Stop.
    await c.patch(`${W}/monitors/${m.json.id}`, { load: { iterations: 50, concurrency: 1 }, notify: [] });
    const r4 = (await c.post(`${W}/monitors/${m.json.id}/runs`)).json;
    await sleep(600);
    expect((await c.post(`${W}/monitor-runs/${r4.id}/cancel`)).status).toBe(200);
    const stopped = await waitRun(c, r4.id);
    expect(stopped.status).toBe('cancelled');
    expect(stopped.locations[0].iterations.length).toBeLessThan(50);
    expect((await c.post(`${W}/monitor-runs/${r4.id}/cancel`)).status).toBe(409);
  });

  test('input is checked: limits, URLs, tests from other workspaces, locations', async () => {
    const bad = async (body: any, re: RegExp) => { const r = await c.post(`${W}/monitors`, { name: 'x', ...body }); expect(r.status, JSON.stringify(r.json)).toBe(400); expect(r.json.error).toMatch(re); };
    await bad({ target: { kind: 'http', url: t.url('/') }, load: { iterations: 1001 } }, /Iterations must be a whole number from 1 to 1000/);
    await bad({ target: { kind: 'http', url: t.url('/') }, load: { concurrency: 21 } }, /Concurrency must be a whole number from 1 to 20/);
    await bad({ target: { kind: 'http', url: 'file:///etc/passwd' } }, /Only http and https/);
    await bad({ target: { kind: 'http', url: '/health' } }, /needs an environment with a base URL/);
    await bad({ target: { kind: 'http', url: t.url('/'), headers: { 'X-A': 'a\r\nInjected: 1' } } }, /one line/);
    await bad({ target: { kind: 'test', testId: 'nope' } }, /Pick a test from this workspace/);
    await bad({ target: { kind: 'http', url: t.url('/') }, locations: ['mloc-elsewhere'] }, /Pick locations from this workspace/);
    await bad({ target: { kind: 'http', url: t.url('/') }, locations: [] }, /at least one location/);
    await bad({ target: { kind: 'ftp' } }, /target.kind/);
    await bad({ target: { kind: 'http', url: t.url('/') }, schedules: [{ cron: 'every day' }] }, /./);
  });

  test('a recorded test: load is the chosen step, finish is the whole test, and every step is timed', async () => {
    const now = Date.now();
    const site = `${base}/fixtures`;
    server.store.saveTest({
      id: 'mon-test', name: 'Open form and type', projectId: 'default', createdAt: now, updatedAt: now, viewport: { width: 1280, height: 800 }, variables: {},
      actions: [
        { id: 'a1', type: 'navigate', url: `${site}/login.html`, timestamp: 0, pageAlias: 'page', metadata: { url: `${site}/login.html` } },
        { id: 'a2', type: 'fill', value: 'ada', target: { tagName: 'input', selectors: [{ strategy: 'css', value: '#u', score: 50 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: `${site}/login.html` } },
      ],
    } as any);
    const m = await c.post(`${W}/monitors`, { name: 'Form', target: { kind: 'test', testId: 'mon-test' }, load: { iterations: 3, concurrency: 2, timeoutMs: 30_000 }, locations: ['local'] });
    expect(m.status, JSON.stringify(m.json)).toBe(200);
    const done = await waitRun(c, (await c.post(`${W}/monitors/${m.json.id}/runs`)).json.id, 90_000);
    expect(done.status, JSON.stringify(done.locations[0].iterations[0])).toBe('passed');
    expect(done.targetLabel).toBe('Test: Open form and type');
    for (const it of done.locations[0].iterations) {
      expect(it.steps).toHaveLength(2);
      expect(it.loadMs).toBe(it.steps![0].durationMs);
      expect(it.finishMs!).toBeGreaterThanOrEqual(it.loadMs!);
    }
    expect(done.stats!.steps!.map((s) => s.index)).toEqual([0, 1]);
    expect(done.stats!.steps![0].name).toMatch(/login\.html/);
  });

  test('deleting a location takes it out of monitors; a monitor left with none is turned off', async () => {
    const l = await c.post(`${W}/monitor-locations`, { name: 'Temporary' });
    const m = await c.post(`${W}/monitors`, { name: 'Only temp', target: { kind: 'http', url: t.url('/ok') }, locations: [l.json.location.id] });
    expect((await c.del(`${W}/monitor-locations/${l.json.location.id}`)).status).toBe(200);
    const after = (await c.get(`${W}/monitors/${m.json.id}`)).json;
    expect(after).toMatchObject({ locations: [], enabled: false });
    expect((await c.post(`${W}/monitors/${m.json.id}/runs`)).json.error).toMatch(/turned off/);
  });
});

// --- schedules (service with a fake clock) -------------------------------------------------------------

test('schedules start runs when due and skip while the previous run is going', async () => {
  const dir = path.join(TMP, 'data-monitor-sched');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const store = new JsonFileStore(dir);
  let now = Date.parse('2026-12-16T10:00:30Z');
  const svc = new MonitorService({ store, network: { mode: 'default' }, workDir: path.join(dir, 'w'), tickMs: 0, startLeadMs: 0, now: () => now, pickupTimeoutMs: 10 * 60_000 });
  store.saveWorkspace({ id: 'ws', name: 'ws', createdAt: now, createdBy: 'u' });
  const loc = store.saveMonitorLocation({ id: 'mloc-x', workspaceId: 'ws', name: 'Remote', tokenHash: 'h', tokenHint: 'abcd', enabled: true, createdAt: now, createdBy: 'u' });
  const m = store.saveMonitor(svc.planSchedules({
    id: 'mon-s', workspaceId: 'ws', name: 'Every 5', target: { kind: 'http', url: 'http://127.0.0.1:9/' }, load: { iterations: 1, concurrency: 1, intervalMs: 0, timeoutMs: 1000 },
    thresholds: {}, locations: [loc.id], schedules: [{ id: 's1', cron: '*/5 * * * *', timezone: 'UTC', enabled: true }], notify: [], enabled: true,
    createdAt: now, createdBy: 'u', updatedAt: now, updatedBy: 'u',
  }));
  expect(m.schedules[0].nextRunAt).toBe(Date.parse('2026-12-16T10:05:00Z'));
  svc.tick();
  expect(store.listMonitorRuns({ workspaceId: 'ws' })).toHaveLength(0);
  now = Date.parse('2026-12-16T10:05:01Z');
  svc.tick();
  const runs = store.listMonitorRuns({ workspaceId: 'ws' });
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ trigger: 'schedule', scheduleId: 's1', status: 'queued' });
  // The agent has not come yet (pickup allows 10 min here), so the next slot finds the run still going.
  now = Date.parse('2026-12-16T10:10:01Z');
  svc.tick();
  let after = store.getMonitor('mon-s')!;
  expect(store.listMonitorRuns({ workspaceId: 'ws' })).toHaveLength(1);
  expect(after.schedules[0].lastSkip?.reason).toMatch(/still going/);
  expect(after.schedules[0].nextRunAt).toBe(Date.parse('2026-12-16T10:15:00Z'));
  // Past the pickup deadline the location is given up on; the next slot runs again.
  now = Date.parse('2026-12-16T10:15:02Z');
  svc.tick();
  const runs2 = store.listMonitorRuns({ workspaceId: 'ws' });
  expect(runs2).toHaveLength(2);
  expect(runs2[1]).toMatchObject({ status: 'error' });
  expect(runs2[1].locations[0].reason).toMatch(/did not pick up/);
  after = store.getMonitor('mon-s')!;
  expect(after.lastRun).toMatchObject({ status: 'error' });
  await svc.close();
});

// --- CLI -----------------------------------------------------------------------------------------------

test('healwright monitor <url>: prints each iteration and the stats, writes JSON, exit code follows the budgets', async () => {
  const t = await new Target().start();
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), cwd: TMP, env: {} as NodeJS.ProcessEnv };
  try {
    mkdirSync(TMP, { recursive: true });
    const code = await main(['monitor', t.url('/ok?delay=30'), '-n', '6', '-c', '3', '--json', 'monitor-cli.json', '--finish-p95', '5000'], io);
    expect(code, out.join('\n')).toBe(0);
    expect(out.join('\n')).toMatch(/6 iterations, 3 at a time/);
    expect(out.join('\n')).toMatch(/Result: 6\/6 passed \(100%\)/);
    expect(out.join('\n')).toMatch(/load +min \d+ ms · avg \d+ ms · p50 \d+ ms · p95 \d+ ms · max \d+ ms/);
    const json = JSON.parse(readFileSync(path.join(TMP, 'monitor-cli.json'), 'utf8'));
    expect(json.iterations).toHaveLength(6);
    expect(json.stats.count).toBe(6);
    out.length = 0;
    expect(await main(['monitor', t.url('/ok?delay=60'), '-n', '2', '-q', '--load-p95', '10'], io)).toBe(1);
    expect(out.join('\n')).toMatch(/FAILED: Load p95 \d+ ms is over the 10 ms budget/);
    expect(await main(['monitor', t.url('/ok'), '-n', '0'], io)).toBe(2);
    expect(await main(['agent'], io)).toBe(2);
  } finally { await t.close(); }
});
