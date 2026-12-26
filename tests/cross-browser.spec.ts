/**
 * Cross-browser replay: Firefox and WebKit next to Chromium, chosen per run in
 * the studio and per CI run, kept apart in run history, the dashboard and
 * alerts. Engines that are not installed are skipped (the repo's CI installs
 * all three in its cross-browser job), so the suite still runs on a machine
 * with Chromium only.
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { bootServer, ROOT, TMP } from './helpers.js';
import { main } from '../src/cli/main.js';
import { browserInfo, browserInstalled, parseBrowsers } from '../src/recorder/browser.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { computeInsights, flakyRanking } from '../src/insights/analytics.js';
import { runsFromReport } from '../src/insights/history.js';
import { alertKey } from '../src/integrations/alerts.js';
import { testLine } from '../src/integrations/format.js';
import { junitXml, markdownSummary } from '../src/ci/reporters.js';
import type { RunReport } from '../src/ci/types.js';
import type { RunRecord } from '../src/insights/types.js';
import type { Action, BrowserName, Execution, TestCase } from '../src/model/actions.js';

const EXAMPLES = path.join(ROOT, 'examples/healwright-tests');
const DIR = path.join(TMP, 'cross-browser');
const installed = browserInfo().filter((b) => b.installed).map((b) => b.name);
const others = (['firefox', 'webkit'] as BrowserName[]).filter((b) => installed.includes(b));

let ctx: Awaited<ReturnType<typeof bootServer>>;
test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  ctx = await bootServer('cross-browser');
});
test.afterAll(async () => { await ctx.server.close(); });

async function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const formTest = (base: string): TestCase => ({
  id: 'xb-form', name: 'Form in any browser', projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 1000, height: 700 }, variables: {},
  actions: [
    { id: 'n', type: 'navigate', url: `${base}/search.html`, timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } },
    { id: 't', type: 'assert', assertion: { kind: 'title', expected: 'Search' }, timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/search.html` } },
  ] as Action[],
});

test('browser lists parse, alias and reject unknown names', () => {
  expect(parseBrowsers(undefined)).toEqual(['chromium']);
  expect(parseBrowsers('firefox, webkit')).toEqual(['firefox', 'webkit']);
  expect(parseBrowsers(['chromium', 'safari', 'chromium'])).toEqual(['chromium', 'webkit']);
  expect(parseBrowsers('all')).toEqual(['chromium', 'firefox', 'webkit']);
  expect(() => parseBrowsers('ie6')).toThrow(/Unknown browser "ie6"/);
  expect(browserInstalled('chromium')).toBe(true);
});

test('the replay engine records the engine and version it ran in', async () => {
  const t = formTest(ctx.base);
  for (const b of ['chromium', ...others] as BrowserName[]) {
    const ex = await new ReplayEngine(t, { browser: b, screenshots: 'off', stepRetries: 0 }, { artifactsDir: path.join(DIR, 'artifacts') }).run();
    expect(ex.status, `${b}: ${ex.logs.map((l) => l.message).join('\n')}`).toBe('passed');
    expect(ex.browser).toBe(b);
    expect(ex.browserVersion).toMatch(/^\d+\./);
  }
});

test('studio API: runs in a chosen browser, refuses unknown or missing engines', async ({ request }) => {
  const api = `http://localhost:${ctx.server.port}/api`;
  const status = await (await request.get(`${api}/status`)).json();
  expect(status.browsers.map((b: { name: string }) => b.name)).toEqual(['chromium', 'firefox', 'webkit']);
  const created: TestCase = await (await request.post(`${api}/tests`, { data: formTest(ctx.base) })).json();

  const bad = await request.post(`${api}/tests/${created.id}/run`, { data: { options: { browser: 'netscape' } } });
  expect(bad.status()).toBeGreaterThanOrEqual(400);
  expect((await bad.json()).error).toMatch(/chromium, firefox or webkit/);
  const missing = (['firefox', 'webkit'] as BrowserName[]).find((b) => !installed.includes(b));
  if (missing) {
    const r = await request.post(`${api}/tests/${created.id}/run`, { data: { options: { browser: missing } } });
    expect((await r.json()).error).toMatch(/not installed.*npx playwright install --with-deps/);
  }

  for (const b of ['chromium', ...others] as BrowserName[]) {
    const { executionId } = await (await request.post(`${api}/tests/${created.id}/run`, { data: { options: { browser: b, screenshots: 'off' } } })).json();
    await expect.poll(async () => (await (await request.get(`${api}/executions/${executionId}`)).json()).status, { timeout: 30_000 }).toBe('passed');
    const ex: Execution = await (await request.get(`${api}/executions/${executionId}`)).json();
    expect(ex.browser).toBe(b);
  }
  // Run history keeps the browser of each studio run.
  // It is written a moment after the run reads as passed.
  await expect.poll(async () => new Set(((await (await request.get(`${api}/tests/${created.id}/runs`)).json()) as RunRecord[]).map((r) => r.browser))).toEqual(new Set(['chromium', ...others]));
  if (others.length) {
    const only: RunRecord[] = await (await request.get(`${api}/workspaces/default/runs?browser=${others[0]}`)).json();
    expect(only.length).toBe(1);
    expect(only[0].browser).toBe(others[0]);
  }
});

test('CLI: --browser runs every test in each engine and tags the reports', async () => {
  test.setTimeout(120_000);
  expect((await cli(['run', EXAMPLES, '--browser', 'opera'])).code).toBe(2);
  const missing = (['firefox', 'webkit'] as BrowserName[]).find((b) => !installed.includes(b));
  if (missing) {
    const r = await cli(['run', EXAMPLES, '--browser', `chromium,${missing}`]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`npx playwright install --with-deps ${missing}`);
  }
  const browsers = ['chromium', ...others];
  const reportDir = path.join(DIR, 'report');
  const r = await cli(['run', EXAMPLES, '--browser', browsers.join(','), '--base-url', `http://localhost:${ctx.server.port}`, '--report-dir', reportDir, '--workers', '2'], { TEST_PASSWORD: 's3cret!' });
  expect(r.code, r.out + r.err).toBe(0);
  const report: RunReport = JSON.parse(readFileSync(path.join(reportDir, 'results.json'), 'utf8'));
  expect(report.options.browsers).toEqual(browsers);
  expect(report.tests.length).toBe(2 * browsers.length);
  for (const b of browsers) expect(report.tests.filter((t) => t.browser === b).length).toBe(2);
  expect(report.tests.every((t) => t.attempts[0].browser === t.browser)).toBe(true);
  const junit = readFileSync(path.join(reportDir, 'junit.xml'), 'utf8');
  expect(junit).toContain('<property name="browser" value="chromium"/>');
  if (others.length) expect(junit).toContain(`[${others[0] === 'firefox' ? 'Firefox' : 'WebKit'}]`);
});

// --- reports, history, dashboard and alerts (no browsers needed) -----------------------

const exec = (status: 'passed' | 'failed', browser: BrowserName, at: number): Execution => ({ id: 'e', testId: 'checkout', status, startedAt: at, finishedAt: at + 10, options: {}, browser, steps: [{ actionId: 'a', index: 0, status }], logs: [] });
function report(startedAt: number, outcomes: Partial<Record<BrowserName, 'passed' | 'failed'>>): RunReport {
  const tests = Object.entries(outcomes).map(([b, o]) => ({
    testId: 'checkout', name: 'Checkout', projectId: 'default', source: 'x.json', browser: b as BrowserName, outcome: o!, durationMs: 10,
    stepNames: ['Pay'], attempts: [exec(o!, b as BrowserName, startedAt)], healedSteps: 0, healProposals: [], ...(o === 'failed' ? { error: 'Step 1: boom', failedStep: 0 } : {}),
  }));
  return {
    tool: 'healwright', version: 1, tenant: 'default', startedAt, finishedAt: startedAt + 100, ci: { provider: 'github-actions', commit: `c${startedAt}` },
    options: { workers: 1, retries: 0, aiHealing: 'off', failOnFlaky: false, browsers: Object.keys(outcomes) as BrowserName[] },
    totals: { total: tests.length, passed: tests.filter((t) => t.outcome === 'passed').length, failed: tests.filter((t) => t.outcome === 'failed').length, flaky: 0, skipped: 0, healedSteps: 0 },
    tests,
  };
}

test('reports name each result with its browser when a run covers several', () => {
  const r = report(1000, { chromium: 'passed', webkit: 'failed' });
  const junit = junitXml(r);
  expect(junit).toContain('name="Checkout [Chromium]"');
  expect(junit).toContain('name="Checkout [WebKit]"');
  expect(markdownSummary(r)).toContain('| Checkout [WebKit] | failed |');
  // A Chromium-only run keeps plain names, as before.
  expect(junitXml(report(1000, { chromium: 'passed' }))).toContain('name="Checkout"');
});

test('uploads keep one history record per test and browser; flakiness is judged per browser', () => {
  const base = Date.UTC(2026, 11, 1);
  const runs: RunRecord[] = [];
  // Chromium always passes and WebKit always fails: a WebKit bug, not a flaky test.
  for (let i = 0; i < 4; i++) runs.push(...runsFromReport(report(base + i * 3_600_000, { chromium: 'passed', webkit: 'failed' }), 'default', 'ci-bot', 'default').runs);
  expect(runs.length).toBe(8);
  expect(new Set(runs.map((r) => r.id)).size).toBe(8);
  expect(runs.filter((r) => r.browser === 'webkit').every((r) => r.id.endsWith(':checkout@webkit'))).toBe(true);
  expect(runs.filter((r) => r.browser === 'chromium').every((r) => r.id.endsWith(':checkout'))).toBe(true);
  expect(flakyRanking(runs)).toEqual([]);

  const one = runsFromReport(report(base, { chromium: 'passed', firefox: 'failed' }), 'default', 'ci-bot', 'default');
  expect(one.batch.browsers).toEqual(['chromium', 'firefox']);
  expect(() => runsFromReport({ ...report(base, { chromium: 'passed' }), tests: [{ ...report(base, { chromium: 'passed' }).tests[0], browser: 'lynx' as BrowserName }] }, 'default', 'x', 'default')).toThrow(/Unknown browser "lynx"/);

  // Firefox that flips between pass and fail is flaky, and is listed as Firefox.
  const ff: RunRecord[] = [];
  ['passed', 'failed', 'passed', 'failed'].forEach((o, i) => ff.push(...runsFromReport(report(base + 10 * 3_600_000 + i, { firefox: o as 'passed' }), 'default', 'ci-bot', 'default').runs));
  const flaky = flakyRanking([...runs, ...ff]);
  expect(flaky.length).toBe(1);
  expect(flaky[0].browser).toBe('firefox');

  const ins = computeInsights([...runs, ...ff], [], { days: 30, now: base + 86_400_000, minutesPerHeal: 15 });
  expect(ins.browsers.map((b) => [b.browser, b.runs, b.passRate])).toEqual([['chromium', 4, 1], ['firefox', 4, 0.5], ['webkit', 4, 0]]);
  const wk = computeInsights([...runs, ...ff], [], { days: 30, now: base + 86_400_000, minutesPerHeal: 15, browser: 'webkit' });
  expect(wk.summary.runs).toBe(4);
  expect(wk.window.browser).toBe('webkit');
});

test('alerts keep browsers apart: a Chromium pass does not "recover" a WebKit failure', () => {
  expect(alertKey({ testId: 't1' })).toBe('t1');
  expect(alertKey({ testId: 't1', browser: 'chromium' })).toBe('t1');
  expect(alertKey({ testId: 't1', browser: 'webkit' })).toBe('t1@webkit');
  const line = testLine({ testId: 't1', testName: 'Checkout', outcome: 'failed', browser: 'webkit', runId: 'r', source: 'ci', attempts: 1, durationMs: 1, error: 'boom' }, 'test.failed');
  expect(line).toBe('Checkout [WebKit]: failed · boom');
});

test('studio UI: the browser picker lists every engine and marks missing ones', async ({ page }) => {
  await page.goto(`http://localhost:${ctx.server.port}/`);
  await page.getByText('Run settings').click();
  const pick = page.getByTestId('run-browser');
  await expect(pick.locator('option')).toHaveCount(3);
  for (const b of ['firefox', 'webkit'] as BrowserName[]) {
    const opt = pick.locator(`option[value="${b}"]`);
    if (installed.includes(b)) await expect(opt).toBeEnabled();
    else { await expect(opt).toHaveAttribute('disabled', ''); await expect(opt).toContainText('not installed'); }
  }
});
