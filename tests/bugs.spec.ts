/**
 * Bug reports from failed runs: the report itself (steps to reproduce,
 * expected vs actual, evidence, history, escaping), the studio API, filing in
 * Jira (fake server), CI bug files and the Bug reports page.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { actualFrom, buildBugReport, bugToJira, bugToMarkdown, expectation } from '../src/bugs/report.js';
import { main } from '../src/cli/main.js';
import type { Action, ElementTarget, Execution, TestCase } from '../src/model/actions.js';
import type { RunRecord } from '../src/insights/types.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let base: string;
let jira: HttpServer;
let jiraPort = 0;
const filed: Array<{ path: string; auth?: string; body: any }> = [];
test.beforeAll(async () => {
  jira = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      filed.push({ path: req.url!, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: '1', key: 'QA-7' }));
    });
  });
  await new Promise<void>((r) => jira.listen(0, '127.0.0.1', r));
  jiraPort = (jira.address() as { port: number }).port;
  const dataDir = path.join(TMP, 'bugs');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: { allowedHosts: [`127.0.0.1:${jiraPort}`], publicUrl: 'https://studio.example.com' } });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await server.close(); await new Promise((r) => jira.close(r)); });

const css = (sel: string, tag = 'input', name?: string): ElementTarget => ({ tagName: tag, accessibleName: name, selectors: [{ strategy: 'css', value: sel, score: 50 }] });
const step = (a: Record<string, unknown>): Action => ({ id: 'a' + Math.random().toString(36).slice(2, 8), timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/fixtures/login.html` }, ...a } as Action);
const failingLogin = () => [
  step({ type: 'navigate', url: `${base}/fixtures/login.html` }),
  step({ type: 'fill', target: css('#u'), value: 'test-user' }),
  step({ type: 'fill', target: css('#p'), value: '••', secretVariable: 'PW_NOT_SET_ANYWHERE', disabled: true }),
  step({ type: 'click', target: css('button[type=submit]', 'button', 'Login') }),
  step({ type: 'assert', target: css('h1', 'h1'), assertion: { kind: 'hasText', expected: 'Dashboard' } }),
  step({ type: 'reload' }),
];

async function api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => undefined) as T };
}
async function runAndWait(testId: string): Promise<Execution> {
  const r = await api('POST', `/api/tests/${testId}/run`, { options: { stepTimeoutMs: 1500, stepRetries: 0, screenshots: 'on-failure' } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  for (let i = 0; i < 200; i++) {
    const e = (await api<Execution>('GET', `/api/executions/${r.json.executionId}`)).json;
    if (e.status !== 'running' && e.status !== 'queued') return e;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('run did not finish');
}

test('the report: steps up to the failure, expected vs actual in plain words, evidence, history, escaping', () => {
  const actions = failingLogin();
  const t = { id: 't1', name: 'Sign in | *admin*', actions, viewport: { width: 1280, height: 800 } };
  const e: Execution = {
    id: 'exec-1', testId: 't1', status: 'failed', startedAt: Date.UTC(2026, 11, 6, 9, 0), options: {},
    steps: actions.map((a, i) => ({ actionId: a.id, index: i, status: i < 4 && i !== 2 ? 'passed' : i === 4 ? 'failed' : 'skipped', ...(i === 4 ? { error: 'expect(locator).toHaveText(expected) failed\n\nExpected string: "Dashboard"\nReceived string: "Sign in"\nTimeout: 1500ms', screenshot: 'exec-1/5.png' } : {}) })),
    logs: [
      { ts: 1, level: 'warn', message: '[page console.error] Uncaught TypeError: x is undefined' },
      { ts: 2, level: 'warn', message: '[page console.error] Uncaught TypeError: x is undefined' },
      { ts: 3, level: 'error', message: '[page page error] boom' },
      { ts: 4, level: 'warn', message: '[page request failed] POST https://api.example.com/login net::ERR_CONNECTION_REFUSED' },
    ],
  };
  const hist = (outcome: RunRecord['outcome'], ago: number, failedStep?: number): RunRecord => ({ id: 'r' + ago, workspaceId: 'w', testId: 't1', testName: 'x', source: 'ci', outcome, startedAt: e.startedAt - ago * 3_600_000, finishedAt: 0, durationMs: 0, attempts: 1, steps: [], heals: [], failedStep, ci: { provider: 'github-actions', commit: 'abcdef1234567' } });
  const b = buildBugReport({ test: t, execution: e, history: [hist('failed', 1, 4), hist('passed', 5), hist('failed', 9, 1)], workspaceName: 'Shop', link: 'https://studio.example.com/x', now: 0 });
  expect(b.steps).toEqual([`Open ${base}/fixtures/login.html`, 'Type "test-user" into input', 'Click button "Login"', 'Assert hasText "Dashboard" on h1']);
  expect(b.failedStep).toBe(4);
  expect(b.expected).toBe('h1 should read “Dashboard”');
  expect(b.actual).toBe('It was "Sign in" (waited for the step timeout).');
  expect(b.title).toBe('Sign in | *admin*: h1 does not read “Dashboard”');
  expect(b.evidence).toEqual({ screenshot: 'exec-1/5.png', consoleErrors: ['Uncaught TypeError: x is undefined'], pageErrors: ['boom'], failedRequests: ['POST https://api.example.com/login net::ERR_CONNECTION_REFUSED'] });
  expect(b.history[0]).toBe('Last passed 2026-12-06 04:00 UTC (ci, commit abcdef1234).');
  expect(b.history[1]).toBe('Failed 3 of the last 4 runs, 2 times at this same step.');
  expect(b.environment.map((x) => x.label)).toEqual(['Page', 'Browser', 'Window', 'When', 'Workspace', 'Run in healwright']);
  // Generated test data: the seed (and data row) go in the report so the developer can replay the same values.
  const withData = buildBugReport({ test: t, execution: { ...e, data: { seed: 'k3x9', row: 1, rowLabel: 'editor', generated: {} } }, now: 0 });
  expect(withData.environment.find((x) => x.label === 'Test data')?.value).toBe('row editor, seed k3x9');

  const md = bugToMarkdown(b, (p) => `https://studio.example.com/artifacts/${p}`);
  expect(md).toContain('## Sign in \\| \\*admin\\*: h1 does not read “Dashboard”');
  expect(md).toContain('4. Assert hasText "Dashboard" on h1 ⟵ **fails here**');
  expect(md).toContain('![failure](https://studio.example.com/artifacts/exec-1/5.png)');
  expect(md).toContain('**Failed network requests**');
  const wiki = bugToJira(b);
  expect(wiki).toContain('# Assert hasText "Dashboard" on h1 *(fails here)*');
  expect(wiki).toContain('||Workspace|Shop|');

  // plain-words "actual" for common errors, and expectation wording
  expect(actualFrom('Element not found: button "Pay". Tried:\n  css #pay -> 0', step({ type: 'click', target: css('#pay', 'button', 'Pay') }))).toBe('The button “Pay” could not be found on the page.');
  expect(actualFrom('page.goto: net::ERR_NAME_NOT_RESOLVED at https://x')).toMatch(/^The page did not load/);
  expect(expectation({ kind: 'url', expected: 'cart', regex: true })).toBe('The address should match “cart”');
  expect(expectation({ kind: 'visible', negate: true }, 'dialog')).toBe('dialog should not be visible');
});

test('studio: report for a failed run, history-aware, and filed in Jira through the workspace integration', async () => {
  const t = (await api<TestCase>('POST', '/api/tests', { name: 'Sign in', actions: failingLogin() })).json;
  const e = await runAndWait(t.id);
  expect(e.status).toBe('failed');
  const r = await api('GET', `/api/runs/${e.id}/bug-report`);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(r.json.report).toMatchObject({ testName: 'Sign in', failedStep: 4, expected: 'h1 should read “Dashboard”', source: 'studio' });
  expect(r.json.report.actual).toContain('"Sign in"');
  expect(r.json.report.evidence.screenshot).toMatch(/\/5\.png$/);
  expect(r.json.markdown).toContain('https://studio.example.com/artifacts/'); // PUBLIC_URL links
  expect(r.json.jira).toEqual([]);
  expect((await api('GET', '/api/runs/nope/bug-report')).status).toBe(404);

  const list = (await api('GET', '/api/workspaces/default/bugs')).json;
  expect(list[0]).toMatchObject({ runId: e.id, testName: 'Sign in', failedStep: 4, source: 'studio' });

  // Jira integration (owner) -> file
  const integ = await api('POST', '/api/workspaces/default/integrations', { kind: 'jira', name: 'QA board', config: { baseUrl: `http://127.0.0.1:${jiraPort}/jira`, projectKey: 'QA', email: 'bot@acme.com' }, secrets: { apiToken: 'tok-secret-123' } });
  expect(integ.status, JSON.stringify(integ.json)).toBe(200);
  const r2 = (await api('GET', `/api/runs/${e.id}/bug-report`)).json;
  expect(r2.jira).toEqual([{ id: integ.json.id, name: 'QA board' }]);
  expect((await api('POST', `/api/runs/${e.id}/bug-report/jira`, { integrationId: 'nope' })).status).toBe(400);
  const f = await api('POST', `/api/runs/${e.id}/bug-report/jira`, { integrationId: integ.json.id, title: 'Login shows the sign-in page again' });
  expect(f.status, JSON.stringify(f.json)).toBe(200);
  expect(f.json).toEqual({ key: 'QA-7', url: `http://127.0.0.1:${jiraPort}/jira/browse/QA-7` });
  const sent = filed[filed.length - 1];
  expect(sent.path).toBe('/jira/rest/api/2/issue');
  expect(sent.body.fields).toMatchObject({ project: { key: 'QA' }, issuetype: { name: 'Bug' }, summary: 'Login shows the sign-in page again', labels: ['healwright'] });
  expect(sent.body.fields.description).toContain('*Steps to reproduce*');
  expect(sent.body.fields.description).not.toContain('tok-secret-123');
  // alerts for this test now comment on QA-7 instead of opening another issue
  expect(server.store.getAlertState(integ.json.id, `issue:${t.id}`)?.issueKey).toBe('QA-7');
  const act = JSON.stringify((await api('GET', '/api/workspaces/default/activity')).json);
  expect(act).toContain('bug.filed');
});

test('CI: a failing test leaves a ready-to-file Markdown bug report next to the other reports', async () => {
  const dir = path.join(TMP, 'bugs-cli');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'login.json'), JSON.stringify({ id: 'login', name: 'Sign in', projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 1000, height: 700 }, variables: {}, actions: failingLogin() }));
  const out: string[] = [];
  const reportDir = path.join(dir, 'report');
  const code = await main(['run', path.join(dir, 'login.json'), '--report-dir', reportDir, '--step-timeout', '2'], { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH } });
  expect(code).toBe(1);
  expect(out.join('\n')).toMatch(/Bug reports \(ready to file\): .*bugs\/ \(1\)/);
  const files = readdirSync(path.join(reportDir, 'bugs'));
  expect(files).toEqual(['sign-in.md']);
  const md = readFileSync(path.join(reportDir, 'bugs', 'sign-in.md'), 'utf8');
  expect(md).toContain('**Steps to reproduce**');
  expect(md).toContain('Assert hasText "Dashboard" on h1 ⟵ **fails here**');
  expect(md).toMatch(/!\[failure\]\(\.\.\/artifacts\/exec-[^/]+\/5\.png\)/);
});

test('Bug reports page: open from a failed run, read and copy the report', async ({ page, context }) => {
  test.setTimeout(60_000);
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const t = (await api<TestCase>('POST', '/api/tests', { name: 'Checkout UI', actions: failingLogin() })).json;
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.goto(base + '/');
  await page.getByTestId('test-select').selectOption(t.id);
  await page.getByTestId('run').click();
  await expect(page.getByTestId('write-bug')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('write-bug').click();
  await expect(page.getByTestId('bugs-page')).toBeVisible();
  await expect(page.getByTestId('nav-bugs')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('bug-expected')).toHaveText('h1 should read “Dashboard”');
  await expect(page.getByTestId('bug-steps').locator('li')).toHaveCount(4);
  await page.getByTestId('bug-title').fill('Login does not reach the dashboard');
  await page.getByTestId('bug-copy').click();
  await expect(page.getByTestId('bug-notice')).toContainText('Copied');
  // The Windows clipboard stores text with CRLF line endings; compare the text, not the platform's newlines.
  expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toMatch(/^## Login does not reach the dashboard\n/);
  await expect(page.getByTestId('bug-row').first()).toContainText('Checkout UI');
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/bug-report.png') });
});
