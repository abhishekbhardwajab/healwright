/**
 * Failure triage: the rules on hand-made executions, then real replays against
 * a small app that fails in each typical way (server error, data clash, JS
 * error, unreachable host, changed page), and the CLI / dashboard output.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { TMP, ROOT } from './helpers.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { clusterFailures, triageExecution } from '../src/triage/classify.js';
import { main } from '../src/cli/main.js';
import { runFromExecution, runsFromReport } from '../src/insights/history.js';
import { computeInsights } from '../src/insights/analytics.js';
import type { Action, Execution, StepResult, TestCase } from '../src/model/actions.js';
import type { StepEvidence } from '../src/triage/types.js';
import type { RunReport } from '../src/ci/types.js';

const DIR = path.join(TMP, 'triage');

// ---------------------------------------------------------------- rules only

function ex(steps: Array<Partial<StepResult>>, extra: Partial<Execution> = {}): Execution {
  return {
    id: 'e', testId: 't', status: 'failed', startedAt: 0, finishedAt: 1, options: {}, logs: [],
    steps: steps.map((s, i) => ({ actionId: `a${i}`, index: i, status: 'passed', ...s })), ...extra,
  };
}
const http = (status: number, url: string, resourceType = 'fetch', method = 'POST'): StepEvidence =>
  ({ kind: 'http', status, url, method, resourceType, message: `${method} ${new URL(url).pathname} -> ${status}` });
const names = ['Open shop', 'Click Order', 'Check confirmation'];

test('rules: each typical failure gets the right category, owner and next step', () => {
  const t = (e: Execution, outcome?: string) => triageExecution({ execution: e, outcome, stepNames: names })!;

  const server = t(ex([{}, { evidence: [http(500, 'https://app.test/api/orders/123')] }, { status: 'failed', error: 'expect(locator).toContainText(expected) failed\nExpected substring: "Order placed"\nReceived string: ""' }]));
  expect(server).toMatchObject({ category: 'product-bug', confidence: 'high', owner: 'developers', step: 2, signature: 'product-bug:http500:POST /api/orders/:id' });
  expect(server.headline).toBe('Server error 500 on POST /api/orders/123');

  const down = t(ex([{ status: 'failed', error: 'page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3999/\nCall log: …' }]));
  expect(down).toMatchObject({ category: 'environment', confidence: 'high', owner: 'devops' });
  expect(down.headline).toContain('Connection refused');

  const gateway = t(ex([{ status: 'failed', error: 'Element not found: button "Order". Tried: …', evidence: [http(503, 'https://app.test/shop', 'document', 'GET')] }]));
  expect(gateway).toMatchObject({ category: 'environment', headline: 'Service unavailable 503 on GET /shop' });

  const clash = t(ex([{}, { evidence: [http(409, 'https://app.test/api/users')] }, { status: 'failed', error: 'expect(locator).toHaveURL failed' }]));
  expect(clash).toMatchObject({ category: 'test-data', confidence: 'high' });
  expect(clash.nextStep).toContain('${fake.email}');
  expect(t(ex([{ status: 'failed', error: 'Expected substring: "Welcome"\nReceived string: "That email is already registered"' }])).category).toBe('test-data');

  expect(t(ex([{ status: 'failed', error: 'Element not found', evidence: [http(401, 'https://app.test/api/me', 'xhr', 'GET')] }])).category).toBe('environment');
  expect(t(ex([{ status: 'failed', error: 'Element not found: x. Tried', evidence: [{ kind: 'pageerror', message: 'TypeError: cart is undefined' }] }])))
    .toMatchObject({ category: 'product-bug', headline: 'JavaScript error on the page: TypeError: cart is undefined' });

  const moved = t(ex([{ status: 'failed', error: 'Element not found: button "Order". Tried:\n  testid=order -> 0', logs: [] }]));
  expect(moved).toMatchObject({ category: 'test-maintenance', owner: 'qa', signature: 'test-maintenance:locator:button order' });

  const changed = t(ex([{}, {}, { status: 'failed', error: 'expect(locator).toHaveText(expected) failed\nExpected string: "Total: 10"\nReceived string: "Total: 12"' }]));
  expect(changed).toMatchObject({ category: 'assertion', headline: 'Check failed at step 3 (Check confirmation): expected "Total: 10", got "Total: 12"' });

  expect(t(ex([{ status: 'failed', error: 'page.waitForURL: Timeout 5000ms exceeded.' }])).category).toBe('performance');
  expect(t(ex([{ status: 'skipped' }], { status: 'stopped' })).category).toBe('performance');
  expect(t(ex([{ status: 'failed', error: 'Secret TEST_PASSWORD is not available. Set the environment variable TEST_PASSWORD.' }])))
    .toMatchObject({ category: 'environment', headline: 'Secret TEST_PASSWORD is not set at step 1 (Open shop)', owner: 'devops' });
  expect(t(ex([{ status: 'failed', error: 'Something odd' }])).category).toBe('unknown');

  // Visual snapshots: a changed screen is a behaviour change to review; no baseline is test upkeep.
  const look = t(ex([{}, {}, { status: 'failed', error: 'Visual change: 4.0% of pixels differ (limit 0.10%).', visual: { status: 'changed', browser: 'chromium', diffRatio: 0.04, maxDiffRatio: 0.001, ai: { verdict: 'change', confidence: 0.9, reasoning: 'The total moved', changes: [], model: 'm' } } }]));
  expect(look).toMatchObject({ category: 'assertion', confidence: 'high', headline: 'Screen looks different at step 3 (Check confirmation)' });
  expect(look.reasons.join(' ')).toContain('real change');
  expect(t(ex([{ status: 'failed', error: 'No baseline', visual: { status: 'missing', browser: 'firefox', maxDiffRatio: 0.001 } }])).category).toBe('test-maintenance');

  // Flaky: classified as flaky, explained by the first failure.
  const first = ex([{ status: 'failed', error: 'page.waitForURL: Timeout 5000ms exceeded.' }]);
  const flaky = triageExecution({ execution: ex([{}], { status: 'passed' }), outcome: 'flaky', earlier: [first], stepNames: names })!;
  expect(flaky).toMatchObject({ category: 'flaky', signature: 'flaky:performance:timeout:open shop' });
  expect(flaky.headline).toContain('Timed out');

  expect(triageExecution({ execution: ex([{}], { status: 'passed' }) })).toBeUndefined();
});

test('rules: evidence from one or two steps back counts; older evidence does not', () => {
  const e = ex([{ evidence: [http(500, 'https://app.test/api/a')] }, {}, {}, { status: 'failed', error: 'Element not found: x. Tried' }]);
  expect(triageExecution({ execution: e })!.category).toBe('test-maintenance');
  const e2 = ex([{}, { evidence: [http(500, 'https://app.test/api/a')] }, {}, { status: 'failed', error: 'Element not found: x. Tried' }]);
  expect(triageExecution({ execution: e2 })!.category).toBe('product-bug');
});

test('clusters: tests failing for one reason are grouped, biggest first', () => {
  const bug = (id: string) => ({ testId: id, name: id, outcome: 'failed', triage: triageExecution({ execution: ex([{ status: 'failed', error: 'x', evidence: [http(500, `https://app.test/api/orders/${id.length}`)] }]), stepNames: [`step of ${id}`] }) });
  const other = { testId: 'z', name: 'z', outcome: 'failed', triage: triageExecution({ execution: ex([{ status: 'failed', error: 'Element not found: a. Tried' }]) }) };
  const cs = clusterFailures([bug('a'), bug('bb'), other, { testId: 'p', name: 'p', outcome: 'passed' }]);
  expect(cs).toHaveLength(2);
  expect(cs[0]).toMatchObject({ category: 'product-bug', tests: [{ testId: 'a' }, { testId: 'bb' }] });
  expect(cs[0].headline).not.toContain('at step'); // shared headline drops the per-test step
});

// ------------------------------------------------------------ real replays

let app: HttpServer;
let base: string;
const page = (body: string) => `<!doctype html><html><head><title>Shop</title><link rel="icon" href="data:,"></head><body>${body}</body></html>`;

test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  app = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const send = (status: number, type: string, body: string) => { res.writeHead(status, { 'content-type': type }); res.end(body); };
    switch (url.pathname) {
      case '/shop': return send(200, 'text/html', page(`<h1>Shop</h1><button onclick="fetch('/api/orders?token=s3cret',{method:'POST'}).then(r=>{ if(r.ok) document.querySelector('#msg').textContent='Order placed' })">Order</button><p id="msg"></p>`));
      case '/signup': return send(200, 'text/html', page(`<h1>Sign up</h1><input aria-label="Email"><button onclick="fetch('/api/users',{method:'POST'}).then(r=>r.json()).then(j=>document.querySelector('#msg').textContent=j.message)">Create account</button><p id="msg"></p>`));
      case '/broken': return send(200, 'text/html', page(`<h1>Cart</h1><button onclick="window.cart.items.push(1)">Add to cart</button><p id="count">0 items</p>`));
      case '/down': return send(503, 'text/html', page('<h1>Maintenance</h1>'));
      case '/api/orders': return send(500, 'application/json', '{"error":"db timeout"}');
      case '/api/users': return send(409, 'application/json', '{"message":"Email already exists"}');
      default: return send(404, 'text/plain', 'nope');
    }
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise((r) => app.close(r)); });

let n = 0;
const step = (a: Partial<Action> & { type: Action['type'] }): Action => ({ id: `s${++n}`, timestamp: 0, pageAlias: 'page', metadata: { url: base }, ...a } as Action);
const btn = (name: string) => ({ tagName: 'BUTTON', role: 'button', accessibleName: name, selectors: [{ strategy: 'role' as const, value: 'button', options: { name }, score: 90 }] });
const byText = (id: string) => ({ tagName: 'P', selectors: [{ strategy: 'css' as const, value: `#${id}`, score: 50 }] });
const tc = (name: string, actions: Action[]): TestCase => ({ id: name.replace(/\W+/g, '-'), name, projectId: 'shop', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {}, actions });

const orderTest = (name = 'Place an order') => tc(name, [
  step({ type: 'navigate', url: `${base}/shop` }),
  step({ type: 'click', target: btn('Order') }),
  step({ type: 'assert', target: byText('msg'), assertion: { kind: 'containsText', expected: 'Order placed' } }),
]);

async function run(t: TestCase) {
  return new ReplayEngine(t, { stepTimeoutMs: 1500, stepRetries: 0, screenshots: 'off' }, { artifactsDir: path.join(DIR, 'artifacts') }).run();
}

test('replay: a server error behind a failed check is a product bug, with the request as evidence', async () => {
  const e = await run(orderTest());
  expect(e.status).toBe('failed');
  expect(e.triage).toMatchObject({ category: 'product-bug', confidence: 'high', headline: 'Server error 500 on POST /api/orders', step: 2 });
  const ev = e.steps.flatMap((s) => s.evidence ?? []);
  expect(ev.find((x) => x.status === 500)).toMatchObject({ kind: 'http', method: 'POST', resourceType: 'fetch', url: `${base}/api/orders` });
  expect(JSON.stringify(ev)).not.toContain('s3cret'); // query strings are dropped
});

test('replay: data clash, JS error, unreachable host, maintenance page and a changed page', async () => {
  const clash = await run(tc('Sign up', [
    step({ type: 'navigate', url: `${base}/signup` }),
    step({ type: 'fill', target: { tagName: 'INPUT', selectors: [{ strategy: 'label', value: 'Email', score: 80 }] }, value: 'ab@example.com' }),
    step({ type: 'click', target: btn('Create account') }),
    step({ type: 'assert', target: byText('msg'), assertion: { kind: 'containsText', expected: 'Welcome' } }),
  ]));
  expect(clash.triage).toMatchObject({ category: 'test-data', headline: 'Test data clash: 409 on POST /api/users' });

  const js = await run(tc('Add to cart', [
    step({ type: 'navigate', url: `${base}/broken` }),
    step({ type: 'click', target: btn('Add to cart') }),
    step({ type: 'assert', target: byText('count'), assertion: { kind: 'hasText', expected: '1 items' } }),
  ]));
  expect(js.triage?.category).toBe('product-bug');
  expect(js.triage?.headline).toMatch(/JavaScript error on the page: TypeError: .*items/);

  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
  const port = (closed.address() as AddressInfo).port;
  await new Promise((r) => closed.close(r));
  const down = await run(tc('Unreachable', [step({ type: 'navigate', url: `http://127.0.0.1:${port}/` })]));
  expect(down.triage).toMatchObject({ category: 'environment', confidence: 'high' });
  expect(down.triage?.headline).toContain('Connection refused');

  const maint = await run(tc('Maintenance', [step({ type: 'navigate', url: `${base}/down` }), step({ type: 'click', target: btn('Order') })]));
  expect(maint.triage).toMatchObject({ category: 'environment', headline: 'Service unavailable 503 on GET /down' });

  const changed = await run(tc('Renamed button', [step({ type: 'navigate', url: `${base}/shop` }), step({ type: 'click', target: btn('Buy now') })]));
  expect(changed.triage).toMatchObject({ category: 'test-maintenance', headline: 'Element not found: button "Buy now" at step 2 (Click button "Buy now")' });
});

test('CLI: root causes are grouped in the console, HTML, JUnit, summary and results.json', async () => {
  const src = path.join(DIR, 'suite');
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, 'a.json'), JSON.stringify(orderTest('Order as guest')));
  writeFileSync(path.join(src, 'b.json'), JSON.stringify(orderTest('Order as member')));
  writeFileSync(path.join(src, 'c.json'), JSON.stringify(tc('Renamed', [step({ type: 'navigate', url: `${base}/shop` }), step({ type: 'click', target: btn('Buy now') })])));
  const summary = path.join(DIR, 'summary.md');
  writeFileSync(summary, '');
  const out: string[] = [];
  const code = await main(['run', src, '--report-dir', path.join(DIR, 'report'), '--step-timeout', '2'], {
    out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary },
  });
  expect(code).toBe(1);
  const text = out.join('\n');
  expect(text).toContain('why: [Product bug] Server error 500 on POST /api/orders');
  expect(text).toContain('Why tests failed (2 root causes):\n  - Product bug (2): Server error 500 on POST /api/orders');
  expect(text).toContain('%0AWhy: [Product bug] Server error 500 on POST /api/orders'); // GitHub annotation body
  const report = JSON.parse(readFileSync(path.join(DIR, 'report/results.json'), 'utf8')) as RunReport;
  expect(report.triage?.map((c) => [c.category, c.tests.length])).toEqual([['product-bug', 2], ['test-maintenance', 1]]);
  expect(report.tests[0].triage?.category).toBe('product-bug');
  const html = readFileSync(path.join(DIR, 'report/index.html'), 'utf8');
  expect(html).toContain('<h2>Why tests failed</h2>');
  expect(html).toContain('Report it to the developers');
  expect(readFileSync(path.join(DIR, 'report/junit.xml'), 'utf8')).toContain('[Product bug] Server error 500 on POST /api/orders\nNext: Report it');
  expect(readFileSync(summary, 'utf8')).toContain('**Product bug** (2 tests): Server error 500 on POST /api/orders');

  // The dashboard keeps the verdict from an upload and groups runs by cause.
  const { runs } = runsFromReport(report, 'shop', 'ci-bot', 'default');
  expect(runs.find((r) => r.testName === 'Order as guest')?.triage).toMatchObject({ category: 'product-bug' });
  const insights = computeInsights(runs, [], { days: 7, minutesPerHeal: 15, now: Date.now() + 1000 });
  expect(insights.causes.byCategory).toEqual([{ category: 'product-bug', runs: 2 }, { category: 'test-maintenance', runs: 1 }]);
  expect(insights.causes.top[0]).toMatchObject({ category: 'product-bug', tests: 2, runs: 2, testNames: ['Order as guest', 'Order as member'] });
  // An uploaded verdict with an unknown category is dropped, not trusted.
  const forged = structuredClone(report);
  (forged.tests[0].triage as { category: string }).category = '<script>';
  expect(runsFromReport(forged, 'shop', 'ci-bot', 'default').runs[0].triage).toBeUndefined();
});

test('studio history: a failed studio run keeps its verdict', async () => {
  const t = orderTest();
  const e = await run(t);
  expect(runFromExecution(e, t)?.triage).toMatchObject({ category: 'product-bug', signature: 'product-bug:http500:POST /api/orders' });
});
