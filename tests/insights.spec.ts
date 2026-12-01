/**
 * Run history and the flaky-test / AI-fix dashboard: the analytics, results.json
 * ingestion (validation, bounds, de-duplication), studio runs and heal
 * decisions feeding history, workspace roles on every endpoint, the CLI upload
 * and the dashboard UI.
 */
import { test, expect, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { computeInsights, flakyRanking, stepStats } from '../src/insights/analytics.js';
import { runsFromReport, runFromExecution, UPLOAD_LIMITS, UploadError } from '../src/insights/history.js';
import type { RunRecord } from '../src/insights/types.js';
import type { RunReport, TestRunResult } from '../src/ci/types.js';
import type { Action, Execution, TestCase } from '../src/model/actions.js';
import { main } from '../src/cli/main.js';
import { seedDemoHistory } from '../scripts/demo-dashboard.js';
import { ROOT, TMP, type Server } from './helpers.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 30, 12);
const PW = 'correct horse battery';

// --- helpers --------------------------------------------------------------------------
let seq = 0;
function run(p: Partial<RunRecord> & Pick<RunRecord, 'testId' | 'outcome' | 'startedAt'>): RunRecord {
  return {
    id: `r${++seq}`, workspaceId: 'default', testName: p.testId, source: 'ci', finishedAt: p.startedAt + 1000, durationMs: 1000, attempts: p.outcome === 'flaky' ? 2 : 1,
    steps: [], heals: [], ...p,
  };
}

function report(over: Partial<RunReport> = {}, tests: Partial<TestRunResult>[] = []): RunReport {
  const startedAt = over.startedAt ?? NOW - 60_000;
  const exec = (status: 'passed' | 'failed', steps: Execution['steps']): Execution => ({ id: 'e' + (++seq), testId: 't', status, startedAt, finishedAt: startedAt + 2000, options: {}, steps, logs: [] });
  return {
    tool: 'healwright', version: 1, tenant: 'default', startedAt, finishedAt: startedAt + 30_000,
    ci: { provider: 'github-actions', branch: 'main', commit: 'abc1234def', runId: '42', runUrl: 'https://github.com/acme/shop/actions/runs/42' },
    options: { workers: 1, retries: 1, aiHealing: 'suggest', failOnFlaky: false },
    totals: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, healedSteps: 0 },
    tests: tests.length ? tests as TestRunResult[] : [
      { testId: 'login', name: 'Login', projectId: 'default', source: 'tests/login.json', outcome: 'passed', durationMs: 2000, stepNames: ['Open /login', 'Click button "Login"'], healedSteps: 1,
        attempts: [exec('passed', [{ actionId: 'a1', index: 0, status: 'passed', durationMs: 300 }, { actionId: 'a2', index: 1, status: 'passed', durationMs: 900, healed: true, screenshot: 'artifacts/x.png' }])],
        healProposals: [{ id: 'h1', actionId: 'a2', stepIndex: 1, field: 'target', source: 'ai', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Log in' }, score: 90 }], confidence: 0.93, model: 'claude', status: 'pending' }] },
      { testId: 'checkout', name: 'Checkout', projectId: 'default', source: 'tests/checkout.json', outcome: 'flaky', durationMs: 5000, stepNames: ['Open /cart', 'Pay'], healedSteps: 0, healProposals: [],
        attempts: [exec('failed', [{ actionId: 'b1', index: 0, status: 'passed', durationMs: 100 }, { actionId: 'b2', index: 1, status: 'failed', durationMs: 4000, error: 'Timeout' }]), exec('passed', [{ actionId: 'b1', index: 0, status: 'passed', durationMs: 120 }, { actionId: 'b2', index: 1, status: 'passed', durationMs: 3000 }])] },
      { testId: 'search', name: 'Search', projectId: 'default', source: 'tests/search.json', outcome: 'failed', durationMs: 1500, stepNames: ['Open /', 'Type "boots"'], healedSteps: 0, healProposals: [], error: 'Step 2: locator resolved to 0 elements', failedStep: 1,
        attempts: [exec('failed', [{ actionId: 'c1', index: 0, status: 'passed', durationMs: 200 }, { actionId: 'c2', index: 1, status: 'failed', durationMs: 1000, error: 'locator resolved to 0 elements\n  at line 2' }])] },
      { testId: 'skipme', name: 'Skipped', projectId: 'default', source: 'x', outcome: 'skipped', durationMs: 0, stepNames: [], healedSteps: 0, healProposals: [], attempts: [] },
    ],
    ...over,
  };
}

class Client {
  cookie?: string;
  bearer?: string;
  constructor(readonly base: string) {}
  async call<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(this.base + url, {
      method,
      headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}), ...(this.bearer ? { authorization: `Bearer ${this.bearer}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
    if (set) this.cookie = set.split(';')[0];
    return { status: res.status, json: await res.json().catch(() => undefined) as T };
  }
  get = <T = any>(u: string) => this.call<T>('GET', u);
  post = <T = any>(u: string, b?: unknown) => this.call<T>('POST', u, b ?? {});
  del = <T = any>(u: string) => this.call<T>('DELETE', u);
}

const servers: Server[] = [];
async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
  const dataDir = path.join(TMP, 'insights-' + name);
  rmSync(dataDir, { recursive: true, force: true });
  const server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, ...cfg });
  servers.push(server);
  return { server, dataDir, base: `http://localhost:${server.port}` };
}
test.afterAll(async () => { for (const s of servers) await s.close(); });
const until = async (fn: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('timed out');
};

// --- analytics ------------------------------------------------------------------------
test.describe('analytics', () => {
  test('flaky ranking: retry passes, repeated flips and mixed commits count; a single regression does not', () => {
    const t0 = NOW - 10 * DAY;
    const runs = [
      // retried-pass test
      run({ testId: 'retry', outcome: 'passed', startedAt: t0 }), run({ testId: 'retry', outcome: 'flaky', startedAt: t0 + DAY }), run({ testId: 'retry', outcome: 'flaky', startedAt: t0 + 2 * DAY }), run({ testId: 'retry', outcome: 'passed', startedAt: t0 + 3 * DAY }),
      // flip-flopping test
      ...['passed', 'failed', 'passed', 'failed'].map((o, i) => run({ testId: 'flip', outcome: o as 'passed', startedAt: t0 + i * DAY })),
      // broke once and stayed broken: a regression, not flaky
      ...['passed', 'passed', 'failed', 'failed'].map((o, i) => run({ testId: 'regress', outcome: o as 'passed', startedAt: t0 + i * DAY })),
      // same commit passed and failed
      run({ testId: 'commit', outcome: 'failed', startedAt: t0, ci: { provider: 'ci', commit: 'c1' } }), run({ testId: 'commit', outcome: 'passed', startedAt: t0 + 1, ci: { provider: 'ci', commit: 'c1' } }),
      // always green
      run({ testId: 'green', outcome: 'passed', startedAt: t0 }), run({ testId: 'green', outcome: 'passed', startedAt: t0 + DAY }),
    ];
    const f = flakyRanking(runs);
    expect(f.map((x) => x.testId)).toEqual(['flip', 'retry', 'commit']);
    expect(f.find((x) => x.testId === 'flip')).toMatchObject({ flips: 3, score: 0.75, passRate: 0.5, lastOutcome: 'failed' });
    expect(f.find((x) => x.testId === 'retry')).toMatchObject({ retryPasses: 2, flips: 0, score: 0.5 });
    expect(f.find((x) => x.testId === 'commit')).toMatchObject({ mixedCommits: 1 });
  });

  test('step stats: failures, healed counts and p95 duration per step', () => {
    const steps = (ms: number, status: 'passed' | 'failed' = 'passed', healed = false) => [{ actionId: 's1', index: 0, name: 'Click', status, durationMs: ms, healed, error: status === 'failed' ? 'boom' : undefined }];
    const runs = Array.from({ length: 20 }, (_, i) => run({ testId: 't', outcome: i === 3 ? 'failed' : 'passed', startedAt: NOW - i * 1000, steps: steps((i + 1) * 100, i === 3 ? 'failed' : 'passed', i < 2) }));
    const [s] = stepStats(runs);
    expect(s).toMatchObject({ runs: 20, failures: 1, failureRate: 0.05, healed: 2, p95Ms: 1900, avgMs: 1050, lastError: 'boom' });
  });

  test('summary, trend, heal outcomes and time saved', () => {
    const heal = (id: string, status: 'accepted' | 'rejected' | 'pending', auto = false) => ({ id, actionId: 'a', stepIndex: 0, stepName: 'Click', source: 'ai' as const, status, auto: auto || undefined });
    const runs = [
      run({ testId: 'a', outcome: 'passed', startedAt: NOW - 1 * DAY, source: 'studio', heals: [heal('h1', 'accepted'), heal('h2', 'rejected')] }),
      run({ testId: 'a', outcome: 'failed', startedAt: NOW - 2 * DAY }),
      run({ testId: 'b', outcome: 'flaky', startedAt: NOW - 2 * DAY, heals: [heal('h3', 'accepted', true), heal('h4', 'pending')] }),
      run({ testId: 'b', outcome: 'passed', startedAt: NOW - 20 * DAY }), // outside a 7-day window, inside the previous one? no: 20 days back
      run({ testId: 'b', outcome: 'failed', startedAt: NOW - 10 * DAY }), // previous 7-day window
    ];
    const i = computeInsights(runs, [], { days: 7, now: NOW, minutesPerHeal: 20 });
    expect(i.summary).toMatchObject({ runs: 3, studioRuns: 1, ciRuns: 2, passed: 1, failed: 1, flaky: 1, passRate: 0.667, passRateDelta: 0.667, testsRun: 2, minutesSaved: 40 });
    expect(i.summary.heals).toEqual({ total: 4, accepted: 2, auto: 1, rejected: 1, pending: 1, ai: 4, fallback: 0, acceptanceRate: 0.667 });
    expect(i.trend).toHaveLength(7);
    expect(i.trend.filter((b) => b.runs).map((b) => [b.runs, b.passRate])).toEqual([[2, 0.5], [1, 1]]);
    expect(i.heals.map((h) => [h.id, h.minutesSaved])).toEqual(expect.arrayContaining([['h1', 20], ['h2', 0], ['h3', 20], ['h4', 0]]));
    // Source filter
    expect(computeInsights(runs, [], { days: 7, now: NOW, minutesPerHeal: 20, source: 'studio' }).summary.runs).toBe(1);
  });
});

// --- results.json ingestion -----------------------------------------------------------
test.describe('results.json ingestion', () => {
  test('keeps only what the dashboard needs, skips skipped tests, reads the deciding attempt', () => {
    const { batch, runs } = runsFromReport(report(), 'default', 'local', 'default');
    expect(batch.totals).toEqual({ total: 3, passed: 1, failed: 1, flaky: 1, healedSteps: 1 });
    expect(runs.map((r) => [r.testId, r.outcome, r.attempts])).toEqual([['login', 'passed', 1], ['checkout', 'flaky', 2], ['search', 'failed', 1]]);
    const login = runs[0];
    expect(login.steps[1]).toEqual({ actionId: 'a2', index: 1, name: 'Click button "Login"', status: 'passed', durationMs: 900, healed: true, error: undefined });
    expect(JSON.stringify(login)).not.toContain('screenshot');
    expect(login.heals[0]).toMatchObject({ id: 'h1', source: 'ai', status: 'pending', confidence: 0.93, locator: "getByRole('button', { name: 'Log in' })" });
    expect(runs[2]).toMatchObject({ error: 'Step 2: locator resolved to 0 elements', failedStep: 1 });
    expect(runs[2].steps[1].error).toBe('locator resolved to 0 elements');
    expect(runs[1].steps[1].status).toBe('passed'); // last attempt decides
    expect(batch.ci.runUrl).toBe('https://github.com/acme/shop/actions/runs/42');
  });

  test('rejects foreign or malformed reports and bounds what one upload may add', () => {
    const bad = (r: unknown, tenant = 'default') => () => runsFromReport(r, 'default', 'u', tenant);
    expect(bad({ tool: 'other' })).toThrow(UploadError);
    expect(bad({ ...report(), version: 2 })).toThrow(/version 2/);
    expect(bad(report({ tenant: 'acme' }))).toThrow(/tenant "acme"/);
    expect(bad(report({}, [{ testId: 'x', outcome: 'weird' as never }]))).toThrow(/Unknown outcome/);
    expect(bad(report({}, [{ name: 'no id', outcome: 'passed' }]))).toThrow(/testId/);
    expect(bad(report({}, Array.from({ length: UPLOAD_LIMITS.tests + 1 }, (_, i) => ({ testId: 't' + i, outcome: 'passed' as const }))))).toThrow(/Too many tests/);
    // javascript: links are not kept
    const { batch } = runsFromReport(report({ ci: { provider: 'ci', runUrl: 'javascript:alert(1)' } }), 'default', 'u', 'default');
    expect(batch.ci.runUrl).toBeUndefined();
  });

  test('studio executions: partial and stopped runs are not history', () => {
    const t = { id: 't1', name: 'T', projectId: 'default', actions: [] as Action[] };
    const e: Execution = { id: 'e1', testId: 't1', status: 'passed', startedAt: NOW, finishedAt: NOW + 10, options: {}, steps: [], logs: [] };
    expect(runFromExecution(e, t)).toMatchObject({ id: 'e1', source: 'studio', outcome: 'passed', durationMs: 10 });
    expect(runFromExecution({ ...e, options: { onlyStep: 1 } }, t)).toBeUndefined();
    expect(runFromExecution({ ...e, options: { fromStep: 2 } }, t)).toBeUndefined();
    expect(runFromExecution({ ...e, status: 'stopped' }, t)).toBeUndefined();
  });
});

// --- API --------------------------------------------------------------------------------
test.describe('API', () => {
  test('single-user: upload a CI run, see it on the dashboard; the same upload twice counts once', async () => {
    const { base } = await boot('solo');
    const c = new Client(base);
    const empty = (await c.get('/api/workspaces/default/insights')).json;
    expect(empty.summary.runs).toBe(0);
    const up = await c.post('/api/workspaces/default/runs', report({ startedAt: Date.now() - 60_000 }));
    expect(up.status).toBe(200);
    expect(up.json).toMatchObject({ runs: 3, duplicate: false });
    // A different run (other start time) is added; the same report again is not.
    const again = await c.post('/api/workspaces/default/runs', report({ startedAt: Date.now() - 120_000 }));
    expect(again.json.duplicate).toBe(false);
    const same = await c.post('/api/workspaces/default/runs', report({ startedAt: up.json.batch.startedAt }));
    expect(same.json).toMatchObject({ duplicate: true, runs: 0 });

    const i = (await c.get('/api/workspaces/default/insights?days=7&source=ci')).json;
    expect(i.summary).toMatchObject({ runs: 6, ciRuns: 6, passed: 2, flaky: 2, failed: 2 });
    expect(i.recentCiRuns).toHaveLength(2);
    expect(i.failingSteps[0]).toMatchObject({ testId: 'search', stepName: 'Type "boots"', failures: 2 });
    expect(i.slowestSteps[0]).toMatchObject({ testId: 'checkout', stepName: 'Pay', p95Ms: 3000 });
    expect(i.heals[0]).toMatchObject({ testName: 'Login', status: 'pending', runSource: 'ci' });
    expect((await c.get('/api/workspaces/default/insights?source=nope')).status).toBe(400);
    expect((await c.get('/api/workspaces/default/insights?minutesPerHeal=30')).json.summary.minutesPerHeal).toBe(30);
    expect((await c.get('/api/workspaces/default/runs?testId=login')).json).toHaveLength(2);
    const acts = (await c.get('/api/workspaces/default/activity')).json.map((e: any) => e.action);
    expect(acts.filter((a: string) => a === 'ci.results_uploaded')).toHaveLength(2);
    expect((await c.post('/api/workspaces/default/runs', { tool: 'nope' })).status).toBe(400);
  });

  test('studio runs and heal decisions feed history; partial runs do not', async () => {
    const { base, server } = await boot('studio');
    const c = new Client(base);
    const url = `${base}/fixtures/login.html`;
    const target = { tagName: 'BUTTON', role: 'button', accessibleName: 'Login', selectors: [{ strategy: 'css', value: '#gone-button', score: 90 }, { strategy: 'role', value: 'button', options: { name: 'Login' }, score: 80 }] };
    const actions = [
      { id: 'nav', type: 'navigate', url, pageAlias: 'page', timestamp: 1, metadata: { url } },
      { id: 'click', type: 'click', target, pageAlias: 'page', timestamp: 2, metadata: { url } },
    ] as unknown as Action[];
    const t = (await c.post('/api/tests', { name: 'Login heal', actions })).json as TestCase;
    const exec = async (options: object) => {
      const { executionId } = (await c.post(`/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 3000, screenshots: 'off', ...options } })).json;
      await until(async () => ['passed', 'failed'].includes((await c.get(`/api/executions/${executionId}`)).json.status));
      return executionId as string;
    };
    const id = await exec({});
    await until(async () => (await c.get(`/api/tests/${t.id}/runs`)).json.length === 1);
    let [rec] = (await c.get(`/api/tests/${t.id}/runs`)).json as RunRecord[];
    expect(rec).toMatchObject({ id, source: 'studio', outcome: 'passed', actorId: 'local', testName: 'Login heal' });
    expect(rec.steps[1]).toMatchObject({ name: 'Click button "Login"', healed: true });
    expect(rec.heals[0]).toMatchObject({ source: 'fallback', status: 'pending' });

    expect((await c.post(`/api/executions/${id}/heals/${rec.heals[0].id}/accept`)).status).toBe(200);
    [rec] = (await c.get(`/api/tests/${t.id}/runs`)).json;
    expect(rec.heals[0]).toMatchObject({ status: 'accepted', decidedBy: 'local' });
    expect((await c.get('/api/workspaces/default/insights')).json.summary).toMatchObject({ runs: 1, minutesSaved: 15, heals: { accepted: 1 } });

    await exec({ onlyStep: 0 });
    await new Promise((r) => setTimeout(r, 300));
    expect((await c.get(`/api/tests/${t.id}/runs`)).json).toHaveLength(1);
    expect(server.store.listRuns({ workspaceId: 'default' })).toHaveLength(1);
  });

  test('roles: viewers read, editors upload, outsiders see nothing; history follows moved tests and leaves with deleted workspaces', async () => {
    const { base } = await boot('roles', { auth: 'local' });
    const admin = new Client(base);
    expect((await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW })).status).toBe(200);
    const people: Record<string, Client> = {};
    for (const k of ['ana', 'vic', 'out']) {
      const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
      const c = new Client(base);
      expect((await c.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW })).status).toBe(200);
      people[k] = c;
    }
    const ws = (await admin.post('/api/workspaces', { name: 'Checkout' })).json.id as string;
    await admin.post(`/api/workspaces/${ws}/members`, { email: 'ana@example.com', role: 'editor' });
    await admin.post(`/api/workspaces/${ws}/members`, { email: 'vic@example.com', role: 'viewer' });
    const { ana, vic, out } = people;

    // CI uploads with an editor's API token.
    const ci = new Client(base);
    ci.bearer = (await ana.post('/api/auth/tokens', { name: 'CI' })).json.token;
    expect((await ci.post(`/api/workspaces/${ws}/runs`, report({ startedAt: Date.now() - 1000 }))).status).toBe(200);
    expect((await vic.post(`/api/workspaces/${ws}/runs`, report({ startedAt: Date.now() - 2000 }))).status).toBe(403);
    expect((await out.post(`/api/workspaces/${ws}/runs`, report())).status).toBe(404);
    expect((await new Client(base).get(`/api/workspaces/${ws}/insights`)).status).toBe(401);

    expect((await vic.get(`/api/workspaces/${ws}/insights`)).json.summary.runs).toBe(3);
    expect((await out.get(`/api/workspaces/${ws}/insights`)).status).toBe(404);
    expect((await out.get(`/api/workspaces/${ws}/runs`)).status).toBe(404);
    // Other workspaces do not see this history.
    expect((await admin.get('/api/workspaces/default/insights')).json.summary.runs).toBe(0);

    // A studio test whose id matches the CI runs: moving it moves its history.
    const tst = (await ana.post('/api/tests', { name: 'Login', workspaceId: ws, actions: [] })).json as TestCase;
    const r2 = report({ startedAt: Date.now() - 500 }, [{ testId: tst.id, name: 'Login', outcome: 'passed', durationMs: 10, stepNames: [], attempts: [], healProposals: [] }]);
    expect((await ana.post(`/api/workspaces/${ws}/runs`, r2)).status).toBe(200);
    expect((await vic.get(`/api/tests/${tst.id}/runs`)).json).toHaveLength(1);
    expect((await out.get(`/api/tests/${tst.id}/runs`)).status).toBe(404);
    expect((await admin.post(`/api/tests/${tst.id}/share`, { workspaceId: 'default', mode: 'move' })).status).toBe(200);
    expect((await admin.get('/api/workspaces/default/insights')).json.summary.runs).toBe(1);
    expect((await vic.get(`/api/workspaces/${ws}/insights`)).json.summary.runs).toBe(3);

    expect((await admin.del(`/api/workspaces/${ws}`)).status).toBe(200);
    expect((await admin.get(`/api/workspaces/${ws}/insights`)).status).toBe(404);
  });
});

// --- CLI ----------------------------------------------------------------------------------
test('CLI: healwright upload sends results.json; failures are reported, not thrown', async () => {
  const { base, server } = await boot('cli');
  const dir = path.join(TMP, 'insights-cli-files');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'results.json');
  writeFileSync(file, JSON.stringify(report({ startedAt: Date.now() - 5000 })));
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), cwd: dir, env: {} };
  expect(await main(['upload', 'results.json', '--upload', base], io)).toBe(0);
  expect(out.join('\n')).toContain('uploaded 3 test run(s)');
  expect(out.join('\n')).toContain('/?dashboard=default');
  expect(await main(['upload', 'results.json', '--upload', base], io)).toBe(0);
  expect(out.join('\n')).toContain('already uploaded');
  expect(server.store.listRuns({ workspaceId: 'default' })).toHaveLength(3);
  expect(await main(['upload', 'results.json', '--upload', base, '--workspace', 'nope'], io)).toBe(1);
  expect(err.join('\n')).toContain('No workspace "nope"');
  expect(await main(['upload', 'results.json'], io)).toBe(2);
});

// --- UI ------------------------------------------------------------------------------------
test.describe('dashboard UI', () => {
  test.beforeAll(() => {
    if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  });

  test('shows trends, flaky tests, slow and failing steps and the heal timeline; filters by source', async ({ page }) => {
    const { base, server } = await boot('ui');
    seedDemoHistory(server.store, 'default');
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.goto(base + '/');
    await page.getByTestId('dashboard-btn').click();
    const dash = page.getByTestId('dashboard');
    await expect(dash.getByText('Test health · My workspace')).toBeVisible();
    await expect(page.getByTestId('kpi-runs-value')).not.toHaveText('0');
    await expect(page.getByTestId('kpi-pass-rate-value')).toHaveText(/^\d+\.\d%$/);
    await expect(page.getByTestId('flaky-table').locator('tbody tr').first()).toBeVisible();
    await expect(page.getByTestId('failing-steps')).toBeVisible();
    await expect(page.getByTestId('slow-steps')).toBeVisible();
    await expect(page.getByTestId('heal-timeline').getByText('Rejected').first()).toBeVisible();
    await expect(page.getByTestId('heal-timeline').getByText('Auto-applied').first()).toBeVisible();
    await expect(page.getByTestId('pass-rate-chart').locator('svg path')).toHaveCount(1);
    await expect(page.getByTestId('runs-chart').locator('rect').first()).toBeAttached();

    // Time saved follows the minutes-per-fix assumption.
    const saved = page.getByTestId('kpi-saved-value');
    await page.getByTestId('minutes-per-heal').fill('60');
    await expect(saved).toHaveText('9.0 h');

    const studioRuns = async () => Number((await page.getByTestId('kpi-runs-value').textContent()) ?? 0);
    const all = await studioRuns();
    await page.getByRole('group', { name: 'Run source' }).getByRole('button', { name: 'Studio' }).click();
    await expect.poll(studioRuns).toBeLessThan(all);
    await page.getByTestId('dashboard-close').click();
    await expect(page.getByTestId('record')).toBeVisible();
  });

  test('upload results.json from the dashboard; empty state explains how to get data', async ({ page }) => {
    const { base } = await boot('ui-upload');
    await page.goto(base + '/?dashboard=default');
    await expect(page.getByTestId('dashboard-empty')).toContainText('--upload');
    await page.getByTestId('upload-results').setInputFiles({ name: 'results.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(report({ startedAt: Date.now() - 5000 }))) });
    await expect(page.getByTestId('dashboard-notice')).toHaveText('Added 3 CI test run(s).');
    await expect(page.getByTestId('kpi-runs-value')).toHaveText('3');
    await expect(page.getByTestId('ci-runs')).toContainText('github-actions');
  });

  test('a viewer sees the dashboard but no upload button', async ({ page }) => {
    const { base } = await boot('ui-viewer', { auth: 'local' });
    const admin = new Client(base);
    await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW });
    const r = await admin.post('/api/users', { name: 'Vic', email: 'vic@example.com' });
    await new Client(base).post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW });
    await admin.post('/api/workspaces/default/members', { email: 'vic@example.com', role: 'viewer' });
    await admin.post('/api/workspaces/default/runs', report({ startedAt: Date.now() - 5000 }));
    await signIn(page, base, 'vic@example.com');
    await page.getByTestId('dashboard-btn').click();
    await expect(page.getByTestId('kpi-runs-value')).toHaveText('3');
    await expect(page.getByTestId('upload-results')).toHaveCount(0);
  });
});

async function signIn(page: Page, base: string, email: string) {
  await page.goto(base + '/');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PW);
  await page.getByTestId('auth-submit').click();
  await expect(page.getByTestId('dashboard-btn')).toBeVisible();
}
