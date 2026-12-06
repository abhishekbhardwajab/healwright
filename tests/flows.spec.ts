/**
 * Shared steps (flows), saved sign-in and always-run clean-up steps.
 *
 * Flows: a test marked kind "flow" that other tests run in place with a
 * useFlow step (params fill its ${name} placeholders). Covers resolving
 * (nesting, loops, exported snapshots), replay with per-step child results,
 * saved sign-in reuse (cookies + local + session storage), heals inside a flow
 * landing on the flow, clean-up steps after a failure, code export, the API,
 * the CI runner and the Shared steps page.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { SessionCache } from '../src/flows/sessions.js';
import { FlowError, fillParams, flattenFlows, placeholders, resolveFlows } from '../src/flows/resolve.js';
import { generatePlaywrightTest } from '../src/codegen/playwright.js';
import { main } from '../src/cli/main.js';
import type { Action, ElementTarget, Execution, TestCase, UseFlowAction } from '../src/model/actions.js';
import type { RunReport } from '../src/ci/types.js';
import { ROOT, TMP, type Server } from './helpers.js';

const SECRET = 's3cret!';
let server: Server;
let base: string;
const dataDir = path.join(TMP, 'flows');
test.beforeAll(async () => {
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: false });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await server.close(); });

const css = (...sels: string[]): ElementTarget => ({ tagName: 'input', selectors: sels.map((value, i) => ({ strategy: 'css' as const, value, score: 50 - i })) });
let n = 0;
const step = (a: Record<string, unknown>): Action => ({ id: `s${++n}`, timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/fixtures/login.html` }, ...a } as Action);
const tc = (id: string, actions: Action[], extra: Partial<TestCase> = {}): TestCase =>
  ({ id, name: id, projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 1000, height: 700 }, variables: {}, actions, ...extra });
const use = (flow: TestCase, extra: Partial<UseFlowAction> = {}): Action => step({ type: 'useFlow', flowId: flow.id, flowName: flow.name, ...extra });

/** Signs in on the demo site; ${user} is a parameter, the password a masked secret. */
const loginFlow = (userSel = '#u') => tc('flow-login', [
  step({ type: 'navigate', url: `${base}/fixtures/login.html` }),
  step({ type: 'fill', target: css(userSel, '#u'), value: '${user}' }),
  step({ type: 'fill', target: css('#p'), value: '••', secretVariable: 'PASSWORD' }),
  step({ type: 'click', target: { tagName: 'button', selectors: [{ strategy: 'css', value: 'button[type=submit]', score: 50 }] } }),
  step({ type: 'assert', assertion: { kind: 'url', expected: 'dashboard\\.html', regex: true } }),
], { name: 'Log in', kind: 'flow', variables: { user: 'nobody' }, reuseSession: true });
const welcome = (who: string) => step({ type: 'assert', target: { tagName: 'p', selectors: [{ strategy: 'css', value: '#hello', score: 50 }] }, assertion: { kind: 'hasText', expected: `Welcome, ${who}` } });

const vault = () => ({ get: (k: string) => (k === 'PASSWORD' ? SECRET : undefined), mask: (s: string) => s.split(SECRET).join('••••'), set() {}, mergeFrom() {} }) as never;
const replay = (t: TestCase, sessions?: SessionCache, opts = {}) =>
  new ReplayEngine(t, { stepTimeoutMs: 3000, stepRetries: 0, screenshots: 'on-failure', ...opts }, { artifactsDir: path.join(dataDir, 'artifacts'), vault: vault(), sessions }).run();

test('resolving: params, flow defaults, nesting, loops, missing flows and exported snapshots', () => {
  const flow = loginFlow();
  const t = tc('t', [use(flow, { params: { user: 'test-user' } }), welcome('test-user')]);
  const r = resolveFlows(t, (id) => (id === flow.id ? flow : undefined));
  const u = r.actions[0] as UseFlowAction;
  expect(u.steps).toHaveLength(5);
  expect((u.steps![1] as { value: string }).value).toBe('test-user');
  expect(u.reuseSession).toBe(true);
  expect(r.variables).toEqual({ user: 'nobody' }); // flow defaults, under the test's own
  expect(t.actions[0]).not.toHaveProperty('steps'); // input untouched
  expect(placeholders(flow.actions)).toEqual(['user']);
  expect(fillParams(flow.actions, { other: 'x' })[1]).toMatchObject({ value: '${user}' });

  // nesting and loops
  const outer = tc('outer', [use(flow), step({ type: 'reload' })], { kind: 'flow', name: 'Outer' });
  const lib = new Map([[flow.id, flow], [outer.id, outer]]);
  const nested = resolveFlows(tc('n', [use(outer)]), (id) => lib.get(id));
  expect(((nested.actions[0] as UseFlowAction).steps![0] as UseFlowAction).steps).toHaveLength(5);
  const loop = tc('loop', [], { kind: 'flow', name: 'Loop' });
  loop.actions = [use(loop)];
  expect(() => resolveFlows(tc('x', [use(loop)]), () => loop)).toThrow(/use themselves/);
  // a normal test cannot be used as shared steps
  expect(() => resolveFlows(tc('x', [use(tc('plain', []))]), (id) => tc(id, []))).toThrow(FlowError);
  // missing flow: error, unless the export embedded its steps
  expect(() => resolveFlows(t, () => undefined)).toThrow(/no longer exist/);
  expect((resolveFlows(r, () => undefined).actions[0] as UseFlowAction).steps).toHaveLength(5);

  // export flattening
  const flat = flattenFlows([...r.actions, step({ type: 'reload', always: true })]);
  expect(flat).toHaveLength(7);
  expect(flat[0].name).toBe('Log in › Open ' + `${base}/fixtures/login.html`);
});

test('replay: shared steps report per-step results; the next run reuses the saved sign-in (cookies and session storage)', async () => {
  const flow = loginFlow();
  const t = resolveFlows(tc('t-reuse', [use(flow, { params: { user: 'test-user' } }), welcome('test-user')]), () => flow);
  const sessions = new SessionCache();
  const first = await replay(t, sessions);
  expect(first.status, JSON.stringify(first.steps)).toBe('passed');
  expect(first.steps[0].children!.map((c) => c.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
  expect(first.steps[0].reusedSession).toBeUndefined();
  expect(sessions.size).toBe(1);
  expect(JSON.stringify(first.logs)).not.toContain(SECRET);

  const second = await replay(t, sessions);
  expect(second.status, JSON.stringify(second.logs)).toBe('passed');
  expect(second.steps[0].reusedSession).toBe(true);
  expect(second.steps[0].children!.every((c) => c.status === 'skipped')).toBe(true);
  // The dashboard reads the user from sessionStorage: restored, so it still says Welcome, test-user.
  expect(second.steps[1].status).toBe('passed');

  // Different params = a different sign-in: not reused.
  const other = resolveFlows(tc('t-other', [use(flow, { params: { user: 'someone' } })]), () => flow);
  expect((await replay(other, sessions)).steps[0].reusedSession).toBeUndefined();

  // A run that used a saved sign-in and then failed drops it.
  const failing = resolveFlows(tc('t-fail', [use(flow, { params: { user: 'test-user' } }), welcome('nobody at all')]), () => flow);
  const f = await replay(failing, sessions);
  expect(f.status).toBe('failed');
  expect(f.steps[0].reusedSession).toBe(true);
  expect((await replay(t, sessions)).steps[0].reusedSession).toBeUndefined(); // signed in for real again
});

test('clean-up steps marked "always" run after a failure; the rest are skipped', async () => {
  const t = tc('t-cleanup', [
    step({ type: 'navigate', url: `${base}/fixtures/index.html` }),
    step({ type: 'click', target: css('#does-not-exist') }),
    step({ type: 'reload' }),
    step({ type: 'navigate', url: `${base}/fixtures/login.html`, always: true }),
    step({ type: 'assert', assertion: { kind: 'title', expected: 'Sign in' }, always: true }),
  ]);
  const e = await replay(t, undefined, { stepTimeoutMs: 800 });
  expect(e.status).toBe('failed');
  expect(e.steps.map((s) => s.status)).toEqual(['passed', 'failed', 'skipped', 'passed', 'passed']);

  // Inside shared steps too: a failing step skips the flow's rest but not its clean-up.
  const flow = tc('flow-c', [step({ type: 'click', target: css('#nope') }), step({ type: 'reload' }), step({ type: 'reload', always: true })], { kind: 'flow', name: 'C' });
  const r = await replay(resolveFlows(tc('t-c2', [step({ type: 'navigate', url: `${base}/fixtures/index.html` }), use(flow)]), () => flow), undefined, { stepTimeoutMs: 800 });
  expect(r.steps[1].children!.map((c) => c.status)).toEqual(['failed', 'skipped', 'passed']);
  expect(r.steps[1].error).toMatch(/Shared step 2\.1 failed/);

  // Code export: clean-up goes in a finally block; shared steps are written out.
  const code = generatePlaywrightTest(resolveFlows(tc('code', [use(flow), ...t.actions]), () => flow));
  expect(code).toMatch(/try \{[\s\S]*\} finally \{\n {4}\/\/ Clean-up: runs even if a step above failed[\s\S]*\n {2}\}\n\}\);\n$/);
  expect(code).toContain('// C › Click input');
  expect(generatePlaywrightTest(tc('unresolved', [use(flow)]))).toContain('Shared steps "C" were not loaded');
});

// --- studio API --------------------------------------------------------------------------
async function api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => undefined) as T };
}
async function runAndWait(testId: string, options: Record<string, unknown> = {}): Promise<Execution> {
  const r = await api('POST', `/api/tests/${testId}/run`, { options: { stepTimeoutMs: 3000, stepRetries: 0, screenshots: 'off', ...options } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  for (let i = 0; i < 300; i++) {
    const e = (await api<Execution>('GET', `/api/executions/${r.json.executionId}`)).json;
    if (e.status !== 'running' && e.status !== 'queued') return e;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('run did not finish');
}

test('studio: extract steps into shared steps, run with saved sign-in, heal inside a flow fixes the flow', async () => {
  const lf = loginFlow('#user-old'); // primary locator is stale; the recorded fallback still works
  const created = (await api<TestCase>('POST', '/api/tests', { name: 'Checkout', actions: [...lf.actions, welcome('test-user')], variables: { user: 'test-user' } })).json;
  // vault: studio runs read secrets from the process env when nothing was recorded
  process.env.PASSWORD = SECRET;
  try {
    expect((await api('POST', `/api/tests/${created.id}/extract-flow`, { from: 0, to: 9, name: 'x' })).status).toBe(400);
    const ex = await api('POST', `/api/tests/${created.id}/extract-flow`, { from: 0, to: 4, name: 'Log in', reuseSession: true });
    expect(ex.status, JSON.stringify(ex.json)).toBe(200);
    const flow = ex.json.flow as TestCase;
    expect(flow).toMatchObject({ kind: 'flow', reuseSession: true, variables: { user: 'test-user' } });
    expect(ex.json.test.actions.map((a: Action) => a.type)).toEqual(['useFlow', 'assert']);
    expect((await api('POST', `/api/tests/${created.id}/extract-flow`, { from: 0, to: 0, name: 'log in' })).json.error).toMatch(/already/);

    const list = (await api('GET', '/api/workspaces/default/flows')).json;
    expect(list.flows).toEqual([expect.objectContaining({ id: flow.id, name: 'Log in', steps: 5, params: ['user'], reuseSession: true, usedBy: [{ id: created.id, name: 'Checkout' }] })]);

    const first = await runAndWait(created.id);
    expect(first.status, JSON.stringify(first.steps)).toBe('passed');
    expect(first.steps[0].children).toHaveLength(5);
    // the stale primary healed with the fallback: the proposal is a fix to the flow
    const h = first.healProposals!.find((p) => p.flowId === flow.id)!;
    expect(h).toBeTruthy();
    const second = await runAndWait(created.id);
    expect(second.steps[0].reusedSession).toBe(true);
    expect((await api('GET', '/api/workspaces/default/flows')).json.savedSessions).toBe(1);

    const acc = await api('POST', `/api/executions/${first.id}/heals/${h.id}/accept`);
    expect(acc.status, JSON.stringify(acc.json)).toBe(200);
    const fixed = (await api<TestCase>('GET', `/api/tests/${flow.id}`)).json;
    expect(fixed.actions[1].target!.selectors[0].value).toBe('#u');
    expect((await api<TestCase>('GET', `/api/tests/${created.id}`)).json.actions).toHaveLength(2); // test itself unchanged

    // guards: in-use flows cannot be deleted or un-shared
    expect((await api('DELETE', `/api/tests/${flow.id}`)).status).toBe(409);
    expect((await api('PATCH', `/api/tests/${flow.id}/flow`, { shared: false })).status).toBe(409);
    expect((await api('PATCH', `/api/tests/${created.id}/flow`, { reuseSession: true })).status).toBe(400);
    expect((await api('PATCH', `/api/tests/${flow.id}/flow`, { sessionTtlMinutes: 0 })).status).toBe(400);
    expect((await api('DELETE', '/api/workspaces/default/flows/sessions')).json.cleared).toBe(1);

    // the JSON export carries the flow's steps, so it runs anywhere; the code export writes them out
    const exported = await (await fetch(`${base}/api/tests/${created.id}/export?format=json`)).json() as TestCase;
    expect((exported.actions[0] as UseFlowAction).steps).toHaveLength(5);
    const code = await (await fetch(`${base}/api/tests/${created.id}/export`)).text();
    expect(code).toContain('// Log in › ');

    // a flow from another workspace is never resolved
    const ws2 = (await api('POST', '/api/workspaces', { name: 'Other' })).json.id;
    const foreign = (await api<TestCase>('POST', '/api/tests', { name: 'Foreign', workspaceId: ws2, actions: [{ ...use(flow), id: 'u1' }] })).json;
    const bad = await api('POST', `/api/tests/${foreign.id}/run`, { options: {} });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/no longer exist/);
  } finally { delete process.env.PASSWORD; }
});

test('CI: flows load with the tests, run inside them, and are not run on their own', async () => {
  const dir = path.join(TMP, 'flows-cli');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const flow = loginFlow();
  writeFileSync(path.join(dir, 'log-in.json'), JSON.stringify(flow));
  const t = tc('ci-checkout', [use(flow, { params: { user: 'test-user' } }), welcome('test-user')], { name: 'Checkout', projectId: 'shop' });
  const t2 = tc('ci-profile', [use(flow, { params: { user: 'test-user' } }), welcome('test-user')], { name: 'Profile', projectId: 'shop' });
  writeFileSync(path.join(dir, 'checkout.json'), JSON.stringify(t));
  writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(t2));
  const out: string[] = [];
  const reportDir = path.join(dir, 'report');
  const code = await main(['run', dir, '--report-dir', reportDir, '--grep', 'Checkout|Profile', '--step-timeout', '4'], { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH, PASSWORD: SECRET } });
  expect(code, out.join('\n')).toBe(0);
  const report = JSON.parse(readFileSync(path.join(reportDir, 'results.json'), 'utf8')) as RunReport;
  expect(report.tests.map((x) => x.name).sort()).toEqual(['Checkout', 'Profile']);
  // one of the two signed in, the other reused it
  expect(report.tests.map((x) => !!x.attempts[0].steps[0].reusedSession).sort()).toEqual([false, true]);
  expect(readFileSync(path.join(reportDir, 'results.json'), 'utf8')).not.toContain(SECRET);
});

test('Shared steps page: make shared steps from a test and add them to another', async ({ page }) => {
  test.setTimeout(60_000);
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const ws = (await api('POST', '/api/workspaces', { name: 'UI flows' })).json.id as string;
  const lf = loginFlow();
  await api('POST', '/api/tests', { name: 'Sign in then search', workspaceId: ws, actions: [...lf.actions, step({ type: 'navigate', url: `${base}/fixtures/search.html` })], variables: { user: 'test-user' } });
  const other = (await api<TestCase>('POST', '/api/tests', { name: 'Profile', workspaceId: ws, actions: [] })).json;
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${base}/?workspace=${ws}`);
  await page.getByTestId('flows-btn').click();
  await expect(page.getByTestId('flows-empty')).toBeVisible();
  await page.getByTestId('extract-test').selectOption({ label: 'Sign in then search' });
  await page.getByTestId('extract-from').fill('1');
  await page.getByTestId('extract-to').fill('5');
  await page.getByTestId('extract-go').click();
  await expect(page.getByTestId('flow-row')).toHaveCount(1);
  await expect(page.getByTestId('flow-row')).toContainText('Used by: Sign in then search');
  await expect(page.getByTestId('flow-reuse')).toBeChecked();
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/shared-steps.png') });

  // open another test and add the shared steps to it from the page
  await page.getByRole('button', { name: 'Back to tests' }).click();
  await page.getByTestId('test-select').selectOption(other.id);
  await page.getByTestId('flows-btn').click();
  await page.getByTestId('flow-use').click();
  await page.locator('input[placeholder^="user"]').fill('test-user');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByTestId('step-title').first()).toHaveText('Run shared steps "Log in" with user=test-user');
  await expect.poll(async () => (await api<TestCase>('GET', `/api/tests/${other.id}`)).json.actions.length, { timeout: 5000 }).toBe(1);
});
