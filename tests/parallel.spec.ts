/**
 * Parallel runs (docs/PARALLEL.md): the studio queues runs past its slots
 * instead of refusing them, and the grid runs headless sessions in the
 * lighter headless shell. A small load test: bursts of real runs and real
 * WebDriver sessions at once must all pass. `npm run parallel-load` is the
 * full measurement.
 */
import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, defaultMaxExecutions, type ServerConfig } from '../src/server/index.js';
import { findChromedriver, headlessShellFor } from '../src/grid/catalog.js';
import { gridOptionsFromEnv } from '../src/grid/hub.js';
import { TMP, type Server } from './helpers.js';

const servers: Server[] = [];
test.afterAll(async () => { for (const s of servers) await s.close(); });

async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'parallel-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: false, ...cfg });
  servers.push(server);
  const base = `http://localhost:${server.port}`;
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', origin: base }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) as any };
  };
  return { server, base, call };
}

const signIn = (base: string) => ({
  name: 'Sign in', variables: {}, actions: [
    { id: 's0', type: 'navigate', url: `${base}/fixtures/login.html`, timestamp: 0, pageAlias: 'page', metadata: { url: '' } },
    { id: 's1', type: 'fill', value: 'test-user', target: { tagName: 'input', selectors: [{ strategy: 'label', value: 'Username', score: 90 }] }, timestamp: 1, pageAlias: 'page', metadata: { url: '' } },
    { id: 's2', type: 'fill', value: 's3cret!', target: { tagName: 'input', selectors: [{ strategy: 'label', value: 'Password', score: 90 }] }, timestamp: 2, pageAlias: 'page', metadata: { url: '' } },
    { id: 's3', type: 'click', target: { tagName: 'button', selectors: [{ strategy: 'role', value: 'button', score: 90, options: { name: 'Login' } }] }, timestamp: 3, pageAlias: 'page', metadata: { url: '' } },
    { id: 's4', type: 'assert', assertion: { kind: 'url', expected: 'dashboard', regex: true }, timestamp: 4, pageAlias: 'page', metadata: { url: '' } },
  ],
});

async function waitAll(call: Awaited<ReturnType<typeof boot>>['call'], ids: string[]) {
  let peakRunning = 0;
  const done = new Map<string, any>();
  while (done.size < ids.length) {
    const states = await Promise.all(ids.filter((id) => !done.has(id)).map(async (id) => [id, (await call('GET', `/api/executions/${id}`)).json] as const));
    let running = 0;
    for (const [id, e] of states) {
      if (e.status === 'running') running++;
      if (e.status !== 'running' && e.status !== 'queued') done.set(id, e);
    }
    peakRunning = Math.max(peakRunning, running);
    await new Promise((r) => setTimeout(r, 100));
  }
  return { results: ids.map((id) => done.get(id)), peakRunning };
}

test('defaults: two studio runs and two grid sessions per CPU core, at least 4', () => {
  expect(defaultMaxExecutions({})).toBe(Math.max(4, 2 * os.cpus().length));
  expect(defaultMaxExecutions({ MAX_EXECUTIONS: '3' })).toBe(3);
  expect(gridOptionsFromEnv({}).maxSessions).toBe(Math.max(4, 2 * os.cpus().length));
  expect(gridOptionsFromEnv({ GRID_MAX_SESSIONS: '2' }).maxSessions).toBe(2);
});

test('studio: more runs than slots wait in the queue and all pass (before: the third was refused)', async () => {
  test.setTimeout(120_000);
  const { base, call } = await boot('queue', { maxExecutions: 2 });
  const t = (await call('POST', '/api/tests', signIn(base))).json;
  const started = await Promise.all(Array.from({ length: 8 }, () => call('POST', `/api/tests/${t.id}/run`, { options: { screenshots: 'off' } })));
  expect(started.map((s) => s.status)).toEqual(Array(8).fill(200));
  expect(started.filter((s) => s.json.queued).length).toBe(6);
  const { results, peakRunning } = await waitAll(call, started.map((s) => s.json.executionId));
  expect(results.map((e) => e.status)).toEqual(Array(8).fill('passed'));
  expect(peakRunning).toBeLessThanOrEqual(2);
  expect(results.some((e) => e.logs.some((l: { message: string }) => /Waiting for a free slot/.test(l.message)))).toBe(true);
});

test('studio: a full queue answers 429; a queued run can be stopped', async () => {
  test.setTimeout(60_000);
  const { base, call } = await boot('full', { maxExecutions: 1, maxQueuedExecutions: 2 });
  const t = (await call('POST', '/api/tests', signIn(base))).json;
  const a = await call('POST', `/api/tests/${t.id}/run`, {});
  const b = await call('POST', `/api/tests/${t.id}/run`, {});
  const c = await call('POST', `/api/tests/${t.id}/run`, {});
  const d = await call('POST', `/api/tests/${t.id}/run`, {});
  expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
  expect(d.status).toBe(429);
  expect(d.json.error).toMatch(/queue is full/);
  expect((await call('POST', `/api/executions/${c.json.executionId}/stop`)).status).toBe(200);
  const { results } = await waitAll(call, [a.json.executionId, b.json.executionId, c.json.executionId]);
  expect(results.map((e) => e.status)).toEqual(['passed', 'passed', 'stopped']);
});

test('studio load: a burst of 3x the default slots at once, all pass', async () => {
  test.setTimeout(240_000);
  const { base, call } = await boot('burst');
  const slots = defaultMaxExecutions({});
  const t = (await call('POST', '/api/tests', signIn(base))).json;
  const n = Math.min(3 * slots, 48);
  const started = await Promise.all(Array.from({ length: n }, () => call('POST', `/api/tests/${t.id}/run`, {})));
  expect(started.every((s) => s.status === 200)).toBe(true);
  const { results, peakRunning } = await waitAll(call, started.map((s) => s.json.executionId));
  expect(results.filter((e) => e.status !== 'passed').map((e) => e.logs.at(-1)?.message)).toEqual([]);
  expect(peakRunning).toBeLessThanOrEqual(slots);
});

test.describe('grid', () => {
  test('the headless shell is found next to Playwright\'s Chromium', () => {
    const files = new Set(['/pw/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell']);
    if (process.platform === 'linux') expect(headlessShellFor('/pw/chromium-1243/chrome-linux64/chrome', (p) => files.has(p))).toBe([...files][0]);
    expect(headlessShellFor('/somewhere/chrome', () => true)).toBeUndefined();
  });

  test('grid load: 8 WebDriver sessions at once in the headless shell, all pass', async () => {
    test.skip(!findChromedriver(), 'needs chromedriver');
    test.setTimeout(240_000);
    const { base, server } = await boot('grid', { grid: { maxSessions: 8, video: false, screenshots: 'errors', queueTimeoutMs: 120_000 } });
    const shell = server.grid!.browsers().find((b) => b.browserName === 'chromium')?.headlessBinary;
    test.skip(!shell, 'no Playwright headless shell installed');
    const hub = `${base}/wd/hub`;
    const wd = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(hub + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, value: ((await r.json().catch(() => ({}))) as { value: any }).value };
    };
    const E = 'element-6066-11e4-a52e-4f735466cecf';
    const outcomes = await Promise.all(Array.from({ length: 8 }, async () => {
      const s = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'chromium' } } });
      if (s.status !== 200) return `session: ${s.value?.message}`;
      const c = (m: string, p: string, b?: unknown) => wd(m, `/session/${s.value.sessionId}${p}`, b);
      try {
        await c('POST', '/timeouts', { implicit: 5000 });
        await c('POST', '/url', { url: `${base}/fixtures/login.html` });
        await c('POST', `/element/${(await c('POST', '/element', { using: 'css selector', value: '#u' })).value[E]}/value`, { text: 'test-user' });
        await c('POST', `/element/${(await c('POST', '/element', { using: 'css selector', value: '#p' })).value[E]}/value`, { text: 's3cret!' });
        await c('POST', `/element/${(await c('POST', '/element', { using: 'css selector', value: 'button[type=submit]' })).value[E]}/click`, {});
        for (let i = 0; i < 50; i++) { if (/dashboard/.test(String((await c('GET', '/url')).value))) return 'passed'; await new Promise((r) => setTimeout(r, 100)); }
        return 'did not reach the dashboard';
      } finally { await c('DELETE', ''); }
    }));
    expect(outcomes).toEqual(Array(8).fill('passed'));
  });
});
