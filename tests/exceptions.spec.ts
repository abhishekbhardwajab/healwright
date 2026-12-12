/**
 * Multi-level exception handling: classification of step errors, the rule
 * chain (step, group, test, run, workspace, built-in, default), recovery
 * steps, built-in handlers, the workspace API and "explain" tool, saving
 * rules on tests and steps, and the CLI --exceptions file.
 */
import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { classifyError } from '../src/exceptions/classify.js';
import { ExceptionHandler, matches } from '../src/exceptions/handler.js';
import { checkPolicy, checkRule, checkRules } from '../src/exceptions/validate.js';
import { ExceptionRuleError, type ExceptionRule } from '../src/exceptions/types.js';
import { resolveFlows } from '../src/flows/resolve.js';
import { triageExecution } from '../src/triage/classify.js';
import { main } from '../src/cli/main.js';
import type { Action, ElementTarget, ExecutionOptions, TestCase, UseFlowAction } from '../src/model/actions.js';
import type { ExceptionPolicy } from '../src/exceptions/types.js';
import type { RunReport } from '../src/ci/types.js';
import { TMP, type Server } from './helpers.js';

let server: Server;
let base: string;
const dataDir = path.join(TMP, 'exceptions');
test.beforeAll(async () => {
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: false });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await server.close(); });

const el = (sel: string, name = sel): ElementTarget => ({ tagName: 'button', accessibleName: name, selectors: [{ strategy: 'css', value: sel, score: 50 }] });
let n = 0;
const step = (a: Record<string, unknown>): Action => ({ id: `s${++n}`, timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/fixtures/exceptions.html` }, ...a } as Action);
const tc = (id: string, actions: Action[], extra: Partial<TestCase> = {}): TestCase =>
  ({ id, name: id, projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 1000, height: 700 }, variables: {}, actions, ...extra });
const open = (q = '') => step({ type: 'navigate', url: `${base}/fixtures/exceptions.html${q}` });
const click = (sel: string, extra: Record<string, unknown> = {}) => step({ type: 'click', target: el(sel), ...extra });
const seeText = (sel: string, text: string, extra: Record<string, unknown> = {}) => step({ type: 'assert', target: el(sel), assertion: { kind: 'hasText', expected: text }, ...extra });
const rule = (r: Partial<ExceptionRule>): ExceptionRule => ({ id: `r${++n}`, name: r.name ?? `rule ${n}`, match: {}, action: 'retry', ...r });
const run = (t: TestCase, opts: ExecutionOptions = {}, exceptions?: ExceptionPolicy) =>
  new ReplayEngine(t, { stepTimeoutMs: 2000, stepRetries: 0, screenshots: 'off', ...opts }, { artifactsDir: path.join(dataDir, 'artifacts'), exceptions }).run();

test.describe('classification and rules', () => {
  test('errors are classified into kinds', () => {
    expect(classifyError('locator.click: Timeout 2000ms exceeded.\nCall log:\n  - <div id="promo">…</div> intercepts pointer events', 'click')).toEqual(['element-blocked', 'timeout']);
    expect(classifyError('Element not found: button "Buy". Tried:\n  css=#buy -> 0', 'click')).toEqual(['element-not-found']);
    expect(classifyError('page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:1/', 'navigate')).toEqual(['network', 'navigation']);
    expect(classifyError('page.goto: Timeout 5000ms exceeded.', 'navigate')).toEqual(['timeout', 'navigation']);
    expect(classifyError('Secret PASSWORD is not available. Set the environment variable PASSWORD.', 'fill')).toEqual(['config']);
    expect(classifyError('Timed out 2000ms waiting for expect(locator).toHaveText(expected)', 'assert')[0]).toBe('assertion');
    expect(classifyError('API check failed: status is 200 (got 503)', 'api', { apiStatus: 503 })).toEqual(['api-check', 'server-error']);
    expect(classifyError('elementHandle.click: Element is not attached to the DOM', 'click')).toEqual(['element-detached']);
    expect(classifyError('Target page, context or browser has been closed', 'click')).toEqual(['crash']);
    expect(classifyError('something odd', 'click', { unexpectedDialog: true })).toEqual(['dialog']);
    expect(classifyError('weird', 'hover')).toEqual(['unknown']);
    expect(classifyError('Element not found', 'click', { evidence: [{ kind: 'http', status: 502, message: 'GET /api -> 502' }] })).toContain('server-error');
  });

  test('rules are validated: kinds, step types, actions, limits, and patterns that could freeze the server', () => {
    const ok = checkRule({ name: 'Popup', match: { kinds: ['element-blocked'], message: '/promo|newsletter/i' }, action: 'retry', retries: 99, delayMs: -5, recovery: [{ do: 'dismissOverlays' }, { do: 'wait', ms: 999999 }] }, 'r');
    expect(ok.retries).toBe(5);
    expect(ok.delayMs).toBeUndefined();
    expect(ok.recovery).toEqual([{ do: 'dismissOverlays' }, { do: 'wait', ms: 60000 }]);
    expect(checkRule({ action: 'continue', match: { kinds: 'timeout' } }, 'r').name).toBe('Continue on timeout');
    const bad = (r: unknown, msg: RegExp) => expect(() => checkRule(r, 'r')).toThrow(msg);
    bad({ action: 'explode' }, /action must be one of/);
    bad({ action: 'retry', match: { kinds: ['nope'] } }, /unknown error kind "nope"/);
    bad({ action: 'retry', match: { stepTypes: ['teleport'] } }, /unknown step type/);
    bad({ action: 'retry', match: { message: '/(a+)+$/' } }, /not allowed/);
    bad({ action: 'retry', match: { message: '/[/' } }, /Invalid regular expression|Unterminated/);
    bad({ action: 'retry', recovery: [{ do: 'rm -rf' }] }, /recovery steps are one of/);
    bad({ action: 'retry', recovery: [{ do: 'click' }] }, /click needs a selector/);
    bad({ action: 'retry', whenExhausted: 'explode' }, /whenExhausted/);
    // Resolved steps of a runFlow recovery are never taken from outside.
    expect(checkRule({ action: 'retry', recovery: [{ do: 'runFlow', flowId: 'f1', steps: [{ type: 'navigate', url: 'file:///etc/passwd' }] }] }, 'r').recovery).toEqual([{ do: 'runFlow', flowId: 'f1' }]);
    expect(() => checkRules(Array.from({ length: 51 }, () => ({ action: 'fail' })))).toThrow(/at most 50 rules/);
    expect(() => checkPolicy({ rules: [], builtins: { 'builtin:nope': false } })).toThrow(ExceptionRuleError);
    expect(checkPolicy([{ action: 'fail' }]).rules).toHaveLength(1);
  });

  test('the chain: step, group, test, run, workspace, built-in, then the default retry', () => {
    const flow: UseFlowAction = { ...step({ type: 'useFlow', flowId: 'f', flowName: 'Log in' }), onError: [rule({ name: 'group', match: { kinds: ['timeout'] }, action: 'continue' })], flowExceptions: [rule({ name: 'flow own', match: { kinds: ['element-not-ready'] }, action: 'continue' })] } as UseFlowAction;
    const a = click('#x', { onError: [rule({ name: 'step', match: { message: 'special' }, action: 'fail' })] });
    const t = tc('t', [a], { exceptions: [rule({ name: 'test', match: { kinds: ['network'] }, action: 'continue' })] });
    const h = new ExceptionHandler({
      test: t, run: [rule({ name: 'run', match: { kinds: ['assertion'] }, action: 'continue' })],
      workspace: { rules: [rule({ name: 'ws', match: { kinds: ['element-not-found'] }, action: 'retry', retries: 2 })] }, platform: 'web', defaultRetries: 1,
    });
    expect(h.levels(a, [flow], 'step').map((l) => `${l.level}:${l.source}`)).toEqual(['step:step', 'group:group "Log in"', 'group:shared steps "Log in"', 'test:test', 'run:run', 'workspace:workspace', 'builtin:built-in', 'default:default']);
    const f = (message: string, kinds: string[]) => ({ message, kinds: kinds as never, stepType: 'click' as const });
    const who = (message: string, kinds: string[]) => { const d = h.decide(f(message, kinds), a, [flow], 'step', new Map()); return `${d.source}/${d.action}`; };
    expect(who('special timeout', ['timeout'])).toBe('step/fail');
    expect(who('x', ['timeout'])).toBe('group "Log in"/continue');
    expect(who('x', ['element-not-ready'])).toBe('shared steps "Log in"/continue');
    expect(who('x', ['network'])).toBe('test/continue');
    expect(who('x', ['assertion'])).toBe('run/continue');
    expect(who('x', ['element-not-found'])).toBe('workspace/retry');
    expect(who('x', ['element-blocked'])).toBe('built-in/retry');
    expect(who('x', ['unknown'])).toBe('default/retry');
    // Retries are counted per rule and step: the workspace rule allows 2, then fails.
    const c = new Map();
    expect(['retry', 'retry', 'fail'].map(() => h.decide(f('x', ['element-not-found']), a, [flow], 'step', c).action)).toEqual(['retry', 'retry', 'fail']);
  });

  test('pass-up rules add their recovery and let the next level decide; exhausted retries can pass up', () => {
    const t = tc('t', [], { exceptions: [
      rule({ name: 'note', action: 'pass-up', recovery: [{ do: 'wait', ms: 10 }], screenshot: true }),
      rule({ name: 'reload once', match: { kinds: ['timeout'] }, action: 'retry', retries: 1, recovery: [{ do: 'reload' }], whenExhausted: 'pass-up' }),
    ] });
    const h = new ExceptionHandler({ test: t, workspace: { rules: [rule({ name: 'ws continue', action: 'continue' })] }, platform: 'web', defaultRetries: 0 });
    const a = click('#x');
    const c = new Map();
    const f = { message: 'Timeout 1ms exceeded', kinds: ['timeout' as const], stepType: 'click' as const };
    const d1 = h.decide(f, a, [], 'step', c);
    expect([d1.rule.name, d1.action, d1.screenshot, d1.recovery.map((r) => r.step.do)]).toEqual(['reload once', 'retry', true, ['wait', 'reload']]);
    const d2 = h.decide(f, a, [], 'step', c);
    expect([d2.rule.name, d2.action, d2.passedUp.map((p) => p.rule.name)]).toEqual(['ws continue', 'continue', ['note', 'reload once']]);
  });

  test('a run handles at most maxHandledPerRun errors, then everything fails', () => {
    const h = new ExceptionHandler({ test: tc('t', []), workspace: { rules: [rule({ action: 'retry', retries: 5 })], maxHandledPerRun: 3 }, platform: 'web', defaultRetries: 1 });
    const a = click('#x');
    const f = { message: 'x', kinds: ['unknown' as const], stepType: 'click' as const };
    const out = Array.from({ length: 5 }, () => h.decide(f, a, [], 'step', new Map()).action);
    expect(out).toEqual(['retry', 'retry', 'retry', 'fail', 'fail']);
  });

  test('matching by message regex, step type, element and URL', () => {
    const f = { message: 'Element not found: button "Pay"', kinds: ['element-not-found' as const], stepType: 'click' as const, url: 'https://shop.test/checkout', targetText: 'Pay | button | css=#pay' };
    expect(matches(rule({ match: { message: '/not found: button "P\\w+"/' } }), f)).toBe(true);
    expect(matches(rule({ match: { stepTypes: ['fill'] } }), f)).toBe(false);
    expect(matches(rule({ match: { target: '#PAY' } }), f)).toBe(true);
    expect(matches(rule({ match: { url: '/checkout$/' } }), f)).toBe(true);
    expect(matches(rule({ match: { url: 'cart' } }), f)).toBe(false);
  });
});

test.describe('replay', () => {
  test('built-in: a newsletter popup over the button is closed and the click retried', async () => {
    const t = tc('promo', [open('?promo=1'), step({ type: 'wait', wait: 'timeout', ms: 200 }), click('#buy'), seeText('#bought', 'Thanks for your order')]);
    const ex = await run(t);
    expect(ex.status).toBe('passed');
    const h = ex.steps[2].exceptions!;
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ level: 'builtin', ruleId: 'builtin:overlay', outcome: 'retried' });
    expect(h[0].kinds[0]).toBe('element-blocked');
    expect(h[0].recovery![0]).toMatch(/clicked "No thanks"/);
    expect(ex.exceptionsHandled).toBe(1);
    // Without built-ins the same run fails.
    const off = await run(t, { builtinHandlers: false });
    expect(off.status).toBe('failed');
    expect(off.steps[2].exceptions).toBeUndefined();
  });

  test('step level: "continue" records the failure as a warning and the test goes on', async () => {
    const t = tc('cont', [open(), click('#missing', { onError: [rule({ name: 'optional banner', match: { kinds: ['element-not-found'] }, action: 'continue' })] }), click('#buy'), seeText('#bought', 'Thanks for your order')]);
    const ex = await run(t, { stepTimeoutMs: 800 });
    expect(ex.status).toBe('passed');
    expect(ex.steps[1]).toMatchObject({ status: 'failed', continued: true });
    expect(ex.steps[1].exceptions![0]).toMatchObject({ level: 'step', outcome: 'continued', ruleName: 'optional banner' });
    expect(ex.logs.some((l) => /continuing: step rule "optional banner"/.test(l.message))).toBe(true);
    // A later real failure is what triage reports, not the continued step.
    const t2 = tc('cont2', [...t.actions.slice(0, 2), seeText('#bought', 'nope')]);
    const ex2 = await run(t2, { stepTimeoutMs: 800 });
    expect(ex2.status).toBe('failed');
    expect(triageExecution({ execution: ex2 })!.step).toBe(2);
  });

  test('test level: session expired -> run the "Sign in" shared steps, then retry the step', async () => {
    const signIn = tc('flow-signin', [click('#signin')], { name: 'Sign in', kind: 'flow' });
    const t = tc('orders', [open(), click('#private'), seeText('#orders', '3 orders')], {
      exceptions: [checkRule({ name: 'Signed out: sign in again', match: { kinds: ['element-not-found', 'element-not-ready'], target: 'private' }, action: 'retry', recovery: [{ do: 'runFlow', flowId: signIn.id }] }, 'r')],
    });
    const resolved = resolveFlows(t, (id) => (id === signIn.id ? signIn : undefined));
    expect((resolved.exceptions![0].recovery![0] as { steps?: Action[] }).steps).toHaveLength(1);
    const ex = await run(resolved, { stepTimeoutMs: 800 });
    expect(ex.status).toBe('passed');
    expect(ex.steps[1].exceptions![0]).toMatchObject({ level: 'test', outcome: 'retried', recovery: ['run shared steps "Sign in": 1 step(s) passed'] });
    expect(ex.steps[1].attempts).toBe(2);
  });

  test('fail fast: a "fail" rule stops the default retries', async () => {
    const t = tc('ff', [open(), seeText('#bought', 'never')]);
    const slow = await run(t, { stepTimeoutMs: 500, stepRetries: 2 });
    expect(slow.steps[1].attempts).toBe(3);
    const fast = await run(t, { stepTimeoutMs: 500, stepRetries: 2 }, { rules: [], builtins: { 'builtin:checks-fail-fast': true } });
    expect(fast.steps[1].attempts).toBe(1);
    expect(fast.steps[1].exceptions![0]).toMatchObject({ level: 'builtin', ruleId: 'builtin:checks-fail-fast', outcome: 'failed' });
  });

  test('group level: a whole shared-steps group is run again when its own rule says so', async () => {
    // Clicking Count twice is needed; the flow clicks once and checks for 2, so it passes on the second run of the group.
    const counter = tc('flow-count', [click('#count'), seeText('#counter', '2')], {
      name: 'Count to two', kind: 'flow',
      exceptions: [rule({ name: 'Run the whole flow again', appliesTo: 'flow', action: 'retry', retries: 1 })],
    });
    const use = step({ type: 'useFlow', flowId: counter.id, flowName: counter.name });
    const t = resolveFlows(tc('grp', [open(), use]), (id) => (id === counter.id ? counter : undefined));
    const ex = await run(t, { stepTimeoutMs: 500 });
    expect(ex.status).toBe('passed');
    expect(ex.steps[1].attempts).toBe(2);
    expect(ex.steps[1].exceptions![0]).toMatchObject({ level: 'group', source: 'shared steps "Count to two"', outcome: 'retried' });
    expect(ex.logs.some((l) => /running the shared steps again/.test(l.message))).toBe(true);
  });

  test('group-level step rules on a useFlow step apply to every step inside it', async () => {
    const flow = tc('flow-opt', [click('#nothing-here'), click('#buy')], { name: 'Buy', kind: 'flow' });
    const use = step({ type: 'useFlow', flowId: flow.id, flowName: flow.name, onError: [rule({ name: 'Skip missing parts', match: { kinds: ['element-not-found'] }, action: 'continue' })] });
    const t = resolveFlows(tc('grp2', [open(), use, seeText('#bought', 'Thanks for your order')]), (id) => (id === flow.id ? flow : undefined));
    const ex = await run(t, { stepTimeoutMs: 500 });
    expect(ex.status).toBe('passed');
    expect(ex.steps[1].children![0]).toMatchObject({ status: 'failed', continued: true });
    expect(ex.steps[1].children![0].exceptions![0].source).toBe('group "Buy"');
  });

  test('an unexpected alert is answered and logged instead of hanging the step', async () => {
    const t = tc('dlg', [open(), click('#alerter'), seeText('#saved', 'Draft saved')]);
    const ex = await run(t);
    expect(ex.status).toBe('passed');
    expect(ex.logs.some((l) => /unexpected alert "Your session expires in 1 minute" dismissed/.test(l.message))).toBe(true);
  });
});

test.describe('studio and CLI', () => {
  const api = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : undefined };
  };

  test('workspace rules: catalog, save, validation, explain, and runs use them', async () => {
    const cat = await api('GET', '/api/exceptions/catalog');
    expect(cat.body.builtins.map((b: { id: string }) => b.id)).toContain('builtin:overlay');
    expect(cat.body.kinds.length).toBeGreaterThan(10);
    expect((await api('GET', '/api/workspaces/default/exceptions')).body).toEqual({ rules: [] });
    expect((await api('PUT', '/api/workspaces/default/exceptions', { rules: [{ action: 'retry', match: { message: '/(x+)+y/' } }] })).status).toBe(400);
    expect((await api('PUT', '/api/workspaces/default/exceptions', { rules: [{ action: 'retry', recovery: [{ do: 'runFlow', flowId: 'not-here' }] }] })).body.error).toMatch(/not in this workspace/);
    const saved = await api('PUT', '/api/workspaces/default/exceptions', {
      rules: [{ name: 'Optional promo button', match: { kinds: ['element-not-found'], target: 'promo' }, action: 'continue' }],
      builtins: { 'builtin:slow-page': false }, unexpectedDialogs: 'accept',
    });
    expect(saved.status).toBe(200);
    expect(saved.body.rules[0].id).toMatch(/^exc-/);
    // explain: which level and rule handle a sample error.
    const ex = await api('POST', '/api/workspaces/default/exceptions/explain', { error: 'Element not found: button "promo". Tried: css=#promo -> 0', stepType: 'click', target: 'button promo' });
    expect(ex.body.kinds).toEqual(['element-not-found']);
    expect(ex.body.decision).toMatchObject({ level: 'workspace', action: 'continue', ruleName: 'Optional promo button' });
    expect(ex.body.levels.find((l: { level: string }) => l.level === 'builtin').rules.map((r: { id: string }) => r.id)).not.toContain('builtin:slow-page');
    // A real run picks the workspace rule up.
    const created = await api('POST', '/api/tests', { name: 'ws rules', actions: [open(), step({ type: 'click', target: el('#promo-x', 'promo') }), click('#buy')] });
    const runRes = await api('POST', `/api/tests/${created.body.id}/run`, { options: { stepTimeoutMs: 600, stepRetries: 0, screenshots: 'off' } });
    let exec: { status: string; steps: Array<{ continued?: boolean; exceptions?: unknown[] }> } | undefined;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const list = (await api('GET', `/api/tests/${created.body.id}/executions`)).body as typeof exec[];
      exec = list?.find((e) => e!.status !== 'running' && e!.status !== 'queued') ?? undefined;
      if (exec && runRes.body.id) break;
    }
    expect(exec?.status).toBe('passed');
    expect(exec?.steps[1].continued).toBe(true);
    await api('PUT', '/api/workspaces/default/exceptions', { rules: [] });
  });

  test('test and step rules are saved with the test and checked', async () => {
    const bad = await api('POST', '/api/tests', { name: 'bad', actions: [click('#a', { onError: [{ action: 'retry', match: { kinds: ['boom'] } }] })] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Step 1: on-error rules, rule 1: unknown error kind "boom"/);
    const ok = await api('POST', '/api/tests', { name: 'ok', actions: [click('#a', { onError: [{ action: 'continue' }] })], exceptions: [{ action: 'retry', retries: 2, match: { kinds: ['timeout'] } }] });
    expect(ok.status).toBe(200);
    expect(ok.body.exceptions[0]).toMatchObject({ action: 'retry', retries: 2 });
    expect(ok.body.actions[0].onError[0]).toMatchObject({ action: 'continue', name: 'Continue on any error' });
    const upd = await api('PUT', `/api/tests/${ok.body.id}`, { exceptions: [{ action: 'nope' }] });
    expect(upd.status).toBe(400);
    const cleared = await api('PUT', `/api/tests/${ok.body.id}`, { exceptions: null });
    expect(cleared.body.exceptions).toBeUndefined();
  });

  test('CLI: --exceptions file applies to every test; --no-builtin-handlers turns built-ins off', async () => {
    const dir = path.join(dataDir, 'cli');
    mkdirSync(dir, { recursive: true });
    const t = tc('cli-test', [open('?promo=1'), step({ type: 'wait', wait: 'timeout', ms: 200 }), click('#maybe-missing'), click('#buy'), seeText('#bought', 'Thanks for your order')]);
    writeFileSync(path.join(dir, 'cli-test.json'), JSON.stringify(t));
    writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ rules: [{ name: 'Optional', match: { target: 'maybe-missing' }, action: 'continue' }] }));
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), cwd: dir, ai: null, env: {} };
    const code = await main(['run', 'cli-test.json', '--exceptions', 'rules.json', '--step-timeout', '1', '--report-dir', 'r1'], io as never);
    expect(out.join('\n')).toMatch(/1 exception rule\(s\) from rules.json/);
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(path.join(dir, 'r1', 'results.json'), 'utf8')) as RunReport;
    const steps = report.tests[0].attempts[0].steps;
    expect(steps[2].continued).toBe(true);
    expect(steps[3].exceptions?.[0].ruleId).toBe('builtin:overlay');
    const code2 = await main(['run', 'cli-test.json', '--exceptions', 'rules.json', '--no-builtin-handlers', '--step-timeout', '1', '--report-dir', 'r2'], io as never);
    expect(code2).toBe(1);
    writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ rules: [{ action: 'explode' }] }));
    expect(await main(['run', 'cli-test.json', '--exceptions', 'bad.json'], io as never)).toBe(2);
  });
});

test.describe('Exceptions page', () => {
  test('workspace rules, built-ins, "try an error", and test and step rules from the UI', async ({ page }) => {
    test.setTimeout(90_000);
    const { existsSync } = await import('node:fs');
    const { execSync } = await import('node:child_process');
    const { ROOT } = await import('./helpers.js');
    if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
    const j = async (method: string, url: string, body?: unknown) => (await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })).json();
    await j('PUT', '/api/workspaces/default/exceptions', { rules: [] });
    const flow = await j('POST', '/api/tests', { name: 'Sign in', kind: 'flow', actions: [open(), click('#signin')] });
    const t = await j('POST', '/api/tests', { name: 'Checkout with promo', actions: [open('?promo=1'), step({ type: 'click', target: el('#promo-banner', 'promo banner') }), click('#buy'), seeText('#bought', 'Thanks for your order')] });
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.goto(base + '/#/exceptions');
    await expect(page.getByTestId('exceptions-page')).toBeVisible();
    await expect(page.getByTestId('exc-levels')).toContainText('Workspace');
    await expect(page.getByTestId('exc-empty')).toBeVisible();
    // Workspace: an optional promo banner, from a template.
    await page.getByTestId('exc-template-optional').click();
    await page.getByTestId('exc-rule').last().getByTestId('exc-target').fill('promo banner');
    await page.getByTestId('exc-rule').last().getByTestId('exc-name').fill('Promo banner is optional');
    await page.getByTestId('exc-template-signin').click();
    await page.getByTestId('exc-rule').last().getByTestId('exc-flow').selectOption(flow.id);
    await page.getByTestId('builtin-checks-fail-fast').check();
    // Try the unsaved rules on an error first.
    await page.getByTestId('exc-try-error').fill('Element not found: button "promo banner". Tried:\n  css=#promo-banner -> 0');
    await page.getByTestId('exc-try').getByPlaceholder('e.g. Accept cookies').fill('promo banner');
    await page.getByTestId('exc-try-btn').click();
    await expect(page.getByTestId('exc-try-decision')).toContainText('Decided by the workspace level: "Promo banner is optional" → continue');
    await page.getByTestId('exceptions-page').evaluate((e) => { e.scrollTop = 0; });
    await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/exceptions-workspace.png') });
    await page.getByTestId('exc-save').click();
    await expect(page.getByTestId('exc-notice')).toContainText('Saved');
    const saved = await j('GET', '/api/workspaces/default/exceptions');
    expect(saved.rules.map((r: ExceptionRule) => r.name)).toEqual(['Promo banner is optional', 'Signed out: run Log in, then retry']);
    expect(saved.rules[1].recovery[0]).toMatchObject({ do: 'runFlow', flowId: flow.id, flowName: 'Sign in' });
    expect(saved.builtins['builtin:checks-fail-fast']).toBe(true);

    // Test and step rules.
    await page.getByTestId('exc-tab-test').click();
    await page.getByTestId('exc-test').selectOption(t.id);
    await page.getByTestId('exc-step').selectOption('2');
    await expect(page.getByTestId('exc-scope-help')).toContainText('Step rules');
    await page.getByTestId('exc-add').click();
    const card = page.getByTestId('exc-rule').last();
    await card.getByTestId('exc-name').fill('Buy: retry twice after closing popups');
    await card.locator('[data-kind="element-blocked"]').click();
    await card.getByTestId('exc-retries').fill('2');
    await card.getByTestId('exc-add-recovery').selectOption('dismissOverlays');
    await page.getByTestId('exc-save-test').click();
    await expect(page.getByTestId('exc-notice')).toContainText('Saved with the test');
    const after = await j('GET', `/api/tests/${t.id}`);
    expect(after.actions[2].onError[0]).toMatchObject({ name: 'Buy: retry twice after closing popups', action: 'retry', retries: 2, match: { kinds: ['element-blocked'] }, recovery: [{ do: 'dismissOverlays' }] });

    // Run it: the promo banner step continues, the click is handled by the step rule.
    await j('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1500, screenshots: 'off' } });
    await expect.poll(async () => server.store.listExecutions(t.id)[0]?.status, { timeout: 30_000 }).toBe('passed');
    const ex = server.store.listExecutions(t.id)[0];
    expect(ex.steps[1].continued).toBe(true);
    expect(ex.steps[2].exceptions?.[0]).toMatchObject({ level: 'step', outcome: 'retried' });
    await page.getByTestId('exc-step').selectOption('');
    await page.reload();
    await page.getByTestId('exc-tab-test').click();
    await page.getByTestId('exc-test').selectOption(t.id);
    await expect(page.getByTestId('exc-last-run')).toContainText('Buy: retry twice after closing popups');
    await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/exceptions-test.png') });
    // The recorder's step list shows the chips.
    await page.getByTestId('nav-studio').click();
    await page.getByTestId('test-select').selectOption(t.id);
    await expect(page.getByTestId('step-onerror')).toContainText('on error: 1 rule');
    await j('PUT', '/api/workspaces/default/exceptions', { rules: [] });
  });
});

test('built-ins never retry fewer times than the step retries setting, and "slow page" is off with 0 retries', () => {
  const a = { id: 'a', type: 'click', timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action;
  const f = { message: 'Element not found', kinds: ['element-not-found' as const], stepType: 'click' as const };
  const attempts = (defaultRetries: number) => {
    const h = new ExceptionHandler({ test: tc('t', []), platform: 'web', defaultRetries });
    const c = new Map();
    let n = 1;
    while (h.decide(f, a, [], 'step', c).action === 'retry') n++;
    return n;
  };
  expect([attempts(0), attempts(1), attempts(3)]).toEqual([1, 2, 4]);
});

test('closing overlays: "Accept all" on a cookie banner, but never "OK" in the app\'s own modal', async () => {
  const wait = step({ type: 'wait', wait: 'timeout', ms: 200 });
  const cookies = await run(tc('cookies', [open('?cookies=1'), wait, click('#buy'), seeText('#bought', 'Thanks for your order')]));
  expect(cookies.status).toBe('passed');
  expect(cookies.steps[2].exceptions![0].recovery![0]).toMatch(/clicked "Accept all"/);
  const modal = await run(tc('modal', [open('?confirm=1'), wait, click('#buy')]), { stepTimeoutMs: 800 });
  expect(modal.status).toBe('failed');
  expect(modal.steps[2].exceptions![0].recovery![0]).toMatch(/no close button found/);
});
