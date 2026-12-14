/**
 * Retries and quarantine: which failures get a re-run (--retry-on), waits
 * between attempts, step retries, studio whole-test retries, and quarantined
 * tests that run and report but never fail a build or alert.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TMP, ROOT } from './helpers.js';
import { main, type Io } from '../src/cli/main.js';
import { exitCodeFor } from '../src/ci/runner.js';
import { junitXml, markdownSummary } from '../src/ci/reporters.js';
import { decideRetry, retryDelayFor } from '../src/triage/retry.js';
import { startServer, retryPolicyFrom } from '../src/server/index.js';
type Server = Awaited<ReturnType<typeof startServer>>;
import type { Action, Execution, StepResult, TestCase } from '../src/model/actions.js';
import type { RunReport, TestRunResult } from '../src/ci/types.js';
import type { RunRecord } from '../src/insights/types.js';

const DIR = path.join(TMP, 'retries');
test.beforeAll(() => { rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true }); });

async function cli(args: string[], env: NodeJS.ProcessEnv = {}, ai?: Io['ai']) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s), cwd: ROOT, env: { PATH: process.env.PATH, ...env }, ai });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const nav = (url: string): Action => ({ id: 'n1', type: 'navigate', url, timestamp: 0, pageAlias: 'page', metadata: { url: 'about:blank' } } as Action);
const titleIs = (title: string): Action => ({ id: 'a1', type: 'assert', assertion: { kind: 'title', expected: title }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
const clickCss = (css: string): Action => ({ id: 'c1', type: 'click', target: { tagName: 'BUTTON', selectors: [{ strategy: 'css', value: css, score: 90 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action);
const tc = (id: string, actions: Action[], extra: Partial<TestCase> = {}): TestCase =>
  ({ id, name: id, projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {}, actions, ...extra });
const writeJson = (file: string, v: unknown) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(v)); return file; };

/** A page that is broken on odd requests and fine on even ones; `broken` decides how. */
async function flakySite(broken: 'title' | 'missing-button' | 'server-500') {
  let hits = 0;
  const times: number[] = [];
  const srv: HttpServer = createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.statusCode = 404; res.end(); return; }
    hits++;
    times.push(Date.now());
    const bad = hits % 2 === 1;
    res.setHeader('content-type', 'text/html');
    if (broken === 'title') res.end(`<title>${bad ? 'Broken' : 'Ready'}</title><h1>hi</h1>`);
    else if (broken === 'missing-button') res.end(`<title>Ready</title>${bad ? '<p>loading…</p>' : '<button id="go">Go</button>'}`);
    else {
      // The page asks an API that fails on the first visit with a 500.
      if (req.url === '/api') { res.statusCode = bad ? 500 : 200; res.end('{}'); return; }
      hits--; times.pop();
      res.end(`<title>Shop</title><button id="go" onclick="fetch('/api').then(r=>{ if(r.ok){const b=document.createElement('p');b.id='done';b.textContent='ok';document.body.append(b);} })">Go</button>`);
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/`, hits: () => hits, reset: () => { hits = 0; times.length = 0; }, times, close: () => srv.close() };
}

const exec = (steps: Partial<StepResult>[], extra: Partial<Execution> = {}): Execution => ({
  id: 'e', testId: 't', status: 'failed', startedAt: 0, finishedAt: 1, options: {}, logs: [],
  steps: steps.map((s, i) => ({ actionId: `a${i}`, index: i, status: 'passed', ...s }) as StepResult), ...extra,
});

test.describe('retry policy', () => {
  test('transient retries environment, slowness and missing elements; not product bugs, checks or data clashes', () => {
    const p = { retries: 2 };
    const env = exec([{ status: 'failed', error: 'page.goto: net::ERR_CONNECTION_REFUSED at http://shop.test/' }]);
    const slow = exec([{ status: 'failed', error: 'Timeout 10000ms exceeded.' }]);
    const missing = exec([{ status: 'failed', error: 'Element not found: button "Pay". Tried css=#pay' }]);
    const bug = exec([{ status: 'failed', error: 'Element not found: x', evidence: [{ kind: 'http', status: 500, method: 'POST', url: 'http://shop.test/api/orders', resourceType: 'fetch', message: 'POST /api/orders 500' }] }]);
    const check = exec([{ status: 'failed', error: 'Expected string: "Ready"\nReceived string: "Broken"' }]);
    const clash = exec([{ status: 'failed', error: 'Email already exists' }]);
    expect(decideRetry(env, 1, p)).toMatchObject({ retry: true, triage: { category: 'environment' } });
    expect(decideRetry(slow, 1, p).retry).toBe(true);
    expect(decideRetry(missing, 1, p).retry).toBe(true);
    for (const e of [bug, check, clash]) {
      const d = decideRetry(e, 1, p);
      expect(d.retry, d.reason).toBe(false);
      expect(d.reason).toMatch(/^Not retried: /);
    }
    expect(decideRetry(bug, 1, p).reason).toContain('product bug');
    // any: everything is re-run, while retries last
    expect(decideRetry(check, 1, { retries: 2, retryOn: 'any' }).retry).toBe(true);
    expect(decideRetry(check, 3, { retries: 2, retryOn: 'any' })).toMatchObject({ retry: false, reason: 'No retries left (2)' });
    expect(decideRetry(env, 1, { retries: 0 })).toMatchObject({ retry: false, reason: 'Retries are off' });
    // an accessibility-only failure never retries
    const a11y = exec([{ status: 'passed' }], { accessibility: { failed: true } as Execution['accessibility'] });
    expect(decideRetry(a11y, 1, { retries: 3, retryOn: 'any' }).reason).toMatch(/accessibility/);
    // the exception chain's verdict is respected: setup problems and user "fail" rules are not re-run
    const config = exec([{ status: 'failed', error: 'Secret TEST_PASSWORD is not available' }]);
    expect(decideRetry(config, 1, p)).toMatchObject({ retry: false, reason: expect.stringMatching(/setup problem/) });
    const ruled = exec([{ status: 'failed', error: 'Element not found: button "Pay". Tried css=#pay', exceptions: [{ attempt: 1, kinds: ['element-not-found'], error: 'Element not found', level: 'test', source: 'test', ruleId: 'r1', ruleName: 'Payment must not retry', action: 'fail', outcome: 'failed' }] }]);
    expect(decideRetry(ruled, 1, p).reason).toContain('exception rule "Payment must not retry" (test level)');
    // a built-in "fail at once" (e.g. a crash) does not block a fresh-browser re-run
    const crash = exec([{ status: 'failed', error: 'Target page, context or browser has been closed', exceptions: [{ attempt: 1, kinds: ['crash'], error: 'closed', level: 'builtin', source: 'builtin', ruleId: 'b', ruleName: 'Crashed', action: 'fail', outcome: 'failed' }] }]);
    expect(decideRetry(crash, 1, p).retry).toBe(true);
    // a step an exception rule continued past does not count as the failure
    expect(decideRetry(exec([{ status: 'failed', continued: true, error: 'x' }], { accessibility: { failed: true } as Execution['accessibility'] }), 1, p).reason).toMatch(/accessibility/);
    // passing never retries
    expect(decideRetry(exec([{}], { status: 'passed' }), 1, p).retry).toBe(false);
  });

  test('retry delay doubles per attempt and is capped; studio options are checked', () => {
    expect([1, 2, 3, 4].map((n) => retryDelayFor({ delayMs: 5000 }, n))).toEqual([0, 5000, 10000, 20000]);
    expect(retryDelayFor({ delayMs: 50_000 }, 4)).toBe(60_000);
    expect(retryDelayFor({}, 3)).toBe(0);
    expect(retryPolicyFrom({ testRetries: 9, retryDelayMs: 999_999 }, false)).toEqual({ retries: 5, retryOn: 'transient', delayMs: 60_000 });
    expect(retryPolicyFrom({ testRetries: 2 }, true).retries).toBe(0); // live session replays never re-run
    expect(() => retryPolicyFrom({ testRetries: -1 }, false)).toThrow(/testRetries/);
    expect(() => retryPolicyFrom({ retryOn: 'sometimes' as never }, false)).toThrow(/retryOn/);
  });
});

test.describe('CLI', () => {
  test('a failed check is not re-run by default; --retry-on any re-runs it and reports flaky', async () => {
    const site = await flakySite('title');
    try {
      const file = writeJson(path.join(DIR, 'title/flaky.json'), tc('flaky-title', [nav(site.url), titleIs('Ready')]));
      const a = await cli(['run', file, '--retries', '2', '--step-timeout', '1', '--report-dir', path.join(DIR, 'r-title-a')]);
      expect(a.code, a.out).toBe(1);
      expect(site.hits()).toBe(1);
      expect(a.out).toContain('2 retries on transient failures');
      expect(a.out).toMatch(/Not retried: a check failed/);
      const rep = JSON.parse(readFileSync(path.join(DIR, 'r-title-a/results.json'), 'utf8')) as RunReport;
      expect(rep.options).toMatchObject({ retries: 2, retryOn: 'transient', quarantine: 'run' });
      expect(rep.tests[0]).toMatchObject({ outcome: 'failed', retryNote: expect.stringMatching(/^Not retried/) });
      expect(rep.tests[0].attempts[0].retry).toMatchObject({ retried: false });
      expect(readFileSync(path.join(DIR, 'r-title-a/junit.xml'), 'utf8')).toContain('<property name="retry" value="Not retried');

      site.reset();
      const b = await cli(['run', file, '--retries', '2', '--retry-on', 'any', '--step-timeout', '1', '--report-dir', path.join(DIR, 'r-title-b')]);
      expect(b.code, b.out).toBe(0);
      expect(b.out).toContain('FLAKY flaky-title');
      expect(site.hits()).toBe(2);
    } finally { site.close(); }
  });

  test('an element that shows up late is re-run, after the retry delay; --step-retries sets tries per step', async () => {
    const site = await flakySite('missing-button');
    try {
      const file = writeJson(path.join(DIR, 'late/late.json'), tc('late-button', [nav(site.url), clickCss('#go')]));
      const r = await cli(['run', file, '--retries', '1', '--retry-delay', '1', '--step-retries', '0', '--step-timeout', '1', '--report-dir', path.join(DIR, 'r-late')]);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain('FLAKY late-button');
      expect(r.out).toContain('1s apart');
      expect(site.times[1] - site.times[0]).toBeGreaterThanOrEqual(1000);
      const rep = JSON.parse(readFileSync(path.join(DIR, 'r-late/results.json'), 'utf8')) as RunReport;
      expect(rep.options).toMatchObject({ retryDelayMs: 1000, stepRetries: 0 });
      const [first, second] = rep.tests[0].attempts;
      expect(first.steps[1]).toMatchObject({ status: 'failed', attempts: 1 }); // no in-run step retry with --step-retries 0
      expect(first.retry).toMatchObject({ retried: true });
      expect(second.status).toBe('passed');
      expect(rep.tests[0].triage).toMatchObject({ category: 'flaky' });
    } finally { site.close(); }
  });

  test('a server error is a product bug: failed at once, not hidden as flaky', async () => {
    const site = await flakySite('server-500');
    try {
      const waitDone: Action = { id: 'w', type: 'wait', wait: 'elementVisible', target: { tagName: 'P', selectors: [{ strategy: 'css', value: '#done', score: 90 }] }, timestamp: 0, pageAlias: 'page', metadata: { url: '' } } as Action;
      const file = writeJson(path.join(DIR, 'bug/bug.json'), tc('server-bug', [nav(site.url), clickCss('#go'), waitDone]));
      const r = await cli(['run', file, '--retries', '2', '--step-retries', '0', '--step-timeout', '2', '--report-dir', path.join(DIR, 'r-bug')]);
      expect(r.code, r.out).toBe(1);
      expect(site.hits()).toBe(1);
      expect(r.out).toMatch(/Not retried: looks like a product bug/);
    } finally { site.close(); }
  });

  test('bad retry flags are configuration errors', async () => {
    for (const args of [['--retries', '9'], ['--retry-on', 'sometimes'], ['--retry-delay', '-1'], ['--step-retries', '7'], ['--quarantine', 'maybe']]) {
      const r = await cli(['run', 'examples/healwright-tests', ...args]);
      expect(r.code, args.join(' ')).toBe(2);
    }
  });
});

test.describe('quarantine', () => {
  test('a quarantined failure is reported but does not fail the build; skip and off modes', async () => {
    const d = path.join(DIR, 'q');
    const bad = writeJson(path.join(d, 'bad.json'), tc('known-flaky', [nav('http://127.0.0.1:9/nothing-here')], { quarantine: { reason: 'QA-1 flaky search', by: 'cli', at: 1 } }));
    const ok = await flakySite('title');
    writeJson(path.join(d, 'good.json'), tc('fine', [nav(ok.url)]));
    const r = await cli(['run', d, '--step-timeout', '2', '--report-dir', path.join(DIR, 'r-q')]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('1 quarantined test(s) run, but cannot fail the build');
    expect(r.out).toMatch(/FAIL \(quarantined: does not fail the build\) known-flaky/);
    expect(r.out).toContain('1 quarantined, not failing the build');
    const rep = JSON.parse(readFileSync(path.join(DIR, 'r-q/results.json'), 'utf8')) as RunReport;
    expect(rep.totals).toMatchObject({ failed: 1, quarantined: 1 });
    expect(rep.tests.find((t) => t.testId === 'known-flaky')).toMatchObject({ outcome: 'failed', quarantined: { reason: 'QA-1 flaky search' } });
    const junit = readFileSync(path.join(DIR, 'r-q/junit.xml'), 'utf8');
    expect(junit).toMatch(/<testsuites name="healwright" tests="2" failures="0" errors="0" skipped="1"/);
    expect(junit).toContain('<skipped message="Quarantined (QA-1 flaky search); failure not counted:');
    expect(junit).not.toContain('<failure');

    expect((await cli(['run', d, '--step-timeout', '2', '--quarantine', 'off', '--report-dir', path.join(DIR, 'r-q-off')])).code).toBe(1);
    const skip = await cli(['run', d, '--quarantine', 'skip', '--report-dir', path.join(DIR, 'r-q-skip')]);
    expect(skip.code).toBe(0);
    const srep = JSON.parse(readFileSync(path.join(DIR, 'r-q-skip/results.json'), 'utf8')) as RunReport;
    expect(srep.tests.find((t) => t.testId === 'known-flaky')).toMatchObject({ outcome: 'skipped', attempts: [] });
    expect(readFileSync(path.join(DIR, 'r-q-skip/junit.xml'), 'utf8')).toContain('<skipped message="Quarantined (QA-1 flaky search); not run"/>');
    expect(bad).toBeTruthy();
    ok.close();
  });

  test('healwright quarantine add / list / remove edits test files', async () => {
    const d = path.join(DIR, 'qcli');
    const f = writeJson(path.join(d, 'checkout.json'), tc('checkout', [nav('about:blank')]));
    writeJson(path.join(d, 'search.json'), tc('search', [nav('about:blank')]));
    const add = await cli(['quarantine', 'add', f, '--reason', 'QA-123 flaky payment iframe']);
    expect(add.code, add.err).toBe(0);
    expect(JSON.parse(readFileSync(f, 'utf8')).quarantine).toMatchObject({ reason: 'QA-123 flaky payment iframe', by: 'cli' });
    const list = await cli(['quarantine', 'list', d]);
    expect(list.out).toMatch(/checkout\tcheckout\t.*QA-123 flaky payment iframe/);
    expect(list.out).toContain('1 quarantined test(s)');
    expect((await cli(['quarantine', 'remove', d])).out).toContain('1 test(s) taken out of quarantine');
    expect(JSON.parse(readFileSync(f, 'utf8')).quarantine).toBeUndefined();
    expect((await cli(['quarantine', 'frobnicate'])).code).toBe(2);
    // a malformed marker in a test file is a configuration error
    writeJson(path.join(d, 'broken.json'), { ...tc('broken', []), quarantine: 'yes' });
    expect((await cli(['run', path.join(d, 'broken.json')])).code).toBe(2);
  });

  test('reports: quarantined flaky and failed tests never decide the exit code', () => {
    const base = (tests: Partial<TestRunResult>[]): RunReport => ({
      tool: 'healwright', version: 1, tenant: 'default', startedAt: 0, finishedAt: 1, ci: { provider: 'local' },
      options: { workers: 1, retries: 1, aiHealing: 'off', failOnFlaky: true },
      totals: { total: tests.length, passed: 0, failed: 1, flaky: 1, skipped: 0, healedSteps: 0, quarantined: 2 },
      tests: tests.map((t) => ({ projectId: 'p', source: 'x', durationMs: 1, stepNames: [], attempts: [], healedSteps: 0, healProposals: [], name: t.testId!, ...t }) as TestRunResult),
    });
    const q = { at: 1, reason: 'known' };
    const r = base([{ testId: 'a', outcome: 'failed', quarantined: q, error: 'boom' }, { testId: 'b', outcome: 'flaky', quarantined: q }]);
    expect(exitCodeFor(r)).toBe(0);
    expect(markdownSummary(r)).toMatch(/^### ✅ healwright: .* 2 quarantined/);
    expect(junitXml(r)).toContain('<property name="quarantined" value="true"/>');
    expect(exitCodeFor(base([{ testId: 'c', outcome: 'flaky' }]))).toBe(1); // --fail-on-flaky still bites unquarantined tests
  });
});

test.describe('studio', () => {
  let server: Server;
  let base: string;
  test.beforeAll(async () => {
    const dataDir = path.join(TMP, 'retries-studio');
    rmSync(dataDir, { recursive: true, force: true });
    server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false });
    base = `http://localhost:${server.port}`;
  });
  test.afterAll(async () => { await server.close(); });
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => undefined) };
  };
  const until = async (fn: () => boolean | Promise<boolean>, ms = 20_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error('timed out');
  };

  test('whole-test retries: a pass on the second attempt is one flaky run in history', async () => {
    const site = await flakySite('missing-button');
    try {
      const t = (await call('POST', '/api/tests', { name: 'Late button', actions: [nav(site.url), clickCss('#go')] })).json as TestCase;
      const { executionId } = (await call('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1000, stepRetries: 0, screenshots: 'off', testRetries: 2 } })).json;
      await until(async () => (await call('GET', `/api/tests/${t.id}/runs`)).json.length === 1);
      const [rec] = (await call('GET', `/api/tests/${t.id}/runs`)).json as RunRecord[];
      expect(rec).toMatchObject({ outcome: 'flaky', attempts: 2, triage: { category: 'flaky' } });
      const execs = (await call('GET', `/api/tests/${t.id}/executions`)).json as Execution[];
      const first = execs.find((e) => e.id === executionId)!;
      const second = execs.find((e) => e.retryOf === executionId)!;
      expect(first).toMatchObject({ status: 'failed', attempt: 1, retry: { retried: true } });
      expect(second).toMatchObject({ status: 'passed', attempt: 2 });
      expect(rec.id).toBe(second.id);
      expect(site.hits()).toBe(2);
      // without retries the same flakiness is a plain failure
      await call('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1000, stepRetries: 0, screenshots: 'off' } });
      await until(async () => (await call('GET', `/api/tests/${t.id}/runs`)).json.length === 2);
      expect((await call('POST', `/api/tests/${t.id}/run`, { options: { testRetries: 'lots' } })).status).toBe(400);
    } finally { site.close(); }
  });

  test('Stop cancels the retries still to come', async () => {
    const site = await flakySite('missing-button');
    try {
      const t = (await call('POST', '/api/tests', { name: 'Stopped', actions: [nav(site.url), clickCss('#nope')] })).json as TestCase;
      const { executionId } = (await call('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1500, stepRetries: 0, screenshots: 'off', testRetries: 3, retryDelayMs: 1000 } })).json;
      await until(async () => site.hits() >= 1);
      await call('POST', `/api/executions/${executionId}/stop`);
      await until(async () => ['stopped', 'failed'].includes((await call('GET', `/api/executions/${executionId}`)).json.status));
      await new Promise((r) => setTimeout(r, 2500));
      expect(site.hits()).toBe(1);
      expect(((await call('GET', `/api/tests/${t.id}/executions`)).json as Execution[]).filter((e) => e.retryOf)).toEqual([]);
    } finally { site.close(); }
  });

  test('quarantine endpoints, history flag, dashboard list and activity', async () => {
    const t = (await call('POST', '/api/tests', { name: 'Known flaky', actions: [nav('http://127.0.0.1:9/')] })).json as TestCase;
    const q = await call('POST', `/api/tests/${t.id}/quarantine`, { reason: 'QA-9 flaky search' });
    expect(q.status).toBe(200);
    expect(q.json.quarantine).toMatchObject({ reason: 'QA-9 flaky search', by: 'local' });
    // an ordinary save never changes it
    await call('PUT', `/api/tests/${t.id}`, { name: 'Known flaky test', quarantine: null });
    expect((await call('GET', `/api/tests/${t.id}`)).json.quarantine).toMatchObject({ reason: 'QA-9 flaky search' });
    const { executionId } = (await call('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 1000, screenshots: 'off' } })).json;
    await until(async () => (await call('GET', `/api/tests/${t.id}/runs`)).json.length === 1);
    expect((await call('GET', `/api/executions/${executionId}`)).json.quarantined).toBe(true);
    expect((await call('GET', `/api/tests/${t.id}/runs`)).json[0]).toMatchObject({ outcome: 'failed', quarantined: true });
    const ins = (await call('GET', '/api/workspaces/default/insights')).json;
    expect(ins.quarantined).toEqual([expect.objectContaining({ testId: t.id, testName: 'Known flaky test', reason: 'QA-9 flaky search' })]);
    expect((await call('POST', `/api/tests/${t.id}/quarantine`, { reason: 42 })).status).toBe(400);
    expect((await call('DELETE', `/api/tests/${t.id}/quarantine`)).json.quarantine).toBeUndefined();
    expect((await call('GET', '/api/workspaces/default/insights')).json.quarantined).toEqual([]);
    const acts = (await call('GET', '/api/workspaces/default/activity')).json.map((e: { action: string }) => e.action);
    expect(acts).toEqual(expect.arrayContaining(['test.quarantined', 'test.released']));
  });
});
