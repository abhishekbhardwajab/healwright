/**
 * Network rules: block, fake, fail, slow down or watch the requests a page
 * makes, per test. Runs against fixtures/site/shop.html, which loads products
 * from api/shop-products.json, posts api/orders on "Buy", and sends api/track
 * beacons.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { NETWORK_PRESETS, NetworkRuleError, checkNetworkRules } from '../src/network/rules.js';
import { generatePlaywrightTest } from '../src/codegen/playwright.js';
import { main } from '../src/cli/main.js';
import type { Action, ElementTarget, Execution, NetworkRule, TestCase } from '../src/model/actions.js';
import type { RunReport } from '../src/ci/types.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let base: string;
const dataDir = path.join(TMP, 'network');
test.beforeAll(async () => {
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, integrations: false });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await server.close(); });

const el = (sel: string, tag = 'p'): ElementTarget => ({ tagName: tag, selectors: [{ strategy: 'css', value: sel, score: 50 }] });
const step = (a: Record<string, unknown>): Action => ({ id: 's' + Math.random().toString(36).slice(2, 8), timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/fixtures/shop.html` }, ...a } as Action);
const open = () => step({ type: 'navigate', url: `${base}/fixtures/shop.html` });
const statusIs = (text: string) => step({ type: 'assert', target: el('#status'), assertion: { kind: 'hasText', expected: text } });
const buy = () => step({ type: 'click', target: el('#buy', 'button') });
const orderIs = (text: string) => step({ type: 'assert', target: el('#order'), assertion: { kind: 'hasText', expected: text } });
const tc = (actions: Action[], network: NetworkRule[]): TestCase => ({ id: 't', name: 'shop', projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 900, height: 600 }, variables: {}, actions, network });
const rule = (r: Partial<NetworkRule>): NetworkRule => ({ id: 'r' + Math.random().toString(36).slice(2, 6), url: '**/api/**', action: 'block', ...r });
const run = (t: TestCase, opts = {}) => new ReplayEngine(t, { stepTimeoutMs: 3000, stepRetries: 0, screenshots: 'off', ...opts }, { artifactsDir: path.join(dataDir, 'artifacts') }).run();

test('rule validation', () => {
  expect(checkNetworkRules([{ url: '**/api/x', action: 'fail' }])).toEqual([{ id: 'rule-1', url: '**/api/x', action: 'fail', status: 500, contentType: 'text/plain' }]);
  expect(checkNetworkRules([{ url: '/orders$/i', action: 'mock', body: '{"a":1}', method: 'post' }])[0]).toMatchObject({ method: 'POST', status: 200, contentType: 'application/json' });
  for (const [bad, msg] of [
    [{ action: 'block' }, /which URLs/], [{ url: 'x', action: 'nuke' }, /action must be/], [{ url: '/[/', action: 'block' }, /regular expression/],
    [{ url: 'x', action: 'fail', status: 200 }, /4xx or 5xx/], [{ url: 'x', action: 'delay', delayMs: 999_999 }, /delay/], [{ url: 'x', action: 'block', method: 'FETCH' }, /method/],
    [{ url: 'x', action: 'mock', contentType: 'a\r\nb' }, /content type/],
  ] as const) expect(() => checkNetworkRules([bad]), JSON.stringify(bad)).toThrow(msg as RegExp);
  expect(() => checkNetworkRules({})).toThrow(NetworkRuleError);
  expect(NETWORK_PRESETS.trackers.rules.length).toBeGreaterThan(5);
});

test('replay: fake answers, errors, blocked calls, method filters, delays and "must call" checks', async () => {
  // fake the product list
  const fake = await run(tc([open(), statusIs('2 products'), step({ type: 'assert', target: el('#products li:first-child', 'li'), assertion: { kind: 'hasText', expected: 'Mock hat – $1' } })],
    [rule({ url: '**/api/shop-products.json', action: 'mock', body: '[{"name":"Mock hat","price":1},{"name":"Mock shoe","price":2}]' })]));
  expect(fake.status, JSON.stringify(fake.steps)).toBe('passed');
  expect(fake.network).toEqual([expect.objectContaining({ action: 'mock', hits: 1, examples: [`GET ${base}/fixtures/api/shop-products.json`] })]);

  // the API returns an error: the page shows its error state
  expect((await run(tc([open(), statusIs('Could not load products (status 503)')], [rule({ url: '**/api/shop-products.json', action: 'fail', status: 503 })]))).status).toBe('passed');

  // checkout: blocked vs faked; a GET-only rule does not touch the POST
  expect((await run(tc([open(), buy(), orderIs('Payment failed (Failed to fetch)')], [rule({ url: '**/api/orders', action: 'block' })]))).status).toBe('passed');
  const placed = await run(tc([open(), buy(), orderIs('Order 42 placed')], [
    rule({ url: '**/api/orders', method: 'GET', action: 'fail' }),
    rule({ url: '**/api/orders', method: 'POST', action: 'mock', body: '{"id":42}' }),
  ]));
  expect(placed.status, JSON.stringify(placed.steps)).toBe('passed');
  expect(placed.network!.map((r) => r.hits)).toEqual([0, 1]);

  // watch + must call: the analytics beacon fires on load and after buying
  const watched = await run(tc([open(), buy(), orderIs('Payment failed (status 404)')], [rule({ url: '**/api/track*', action: 'watch', expectCalled: true })]));
  expect(watched.status).toBe('passed');
  expect(watched.network![0].hits).toBe(1); // only "view": the purchase failed (no real orders API), so no "buy" beacon
  // a call that never happens fails the run, even though every step passed
  const missing = await run(tc([open(), statusIs('3 products')], [rule({ url: '**/api/orders', action: 'watch', expectCalled: true })]));
  expect(missing.status).toBe('failed');
  expect(missing.steps.every((s) => s.status === 'passed')).toBe(true);
  expect(missing.logs.some((l) => l.message === 'Expected a request matching "**/api/orders" but none was made')).toBe(true);

  // slow API: the step waits it out
  const slow = await run(tc([open(), statusIs('3 products')], [rule({ url: '**/api/shop-products.json', action: 'delay', delayMs: 1200 })]));
  expect(slow.status).toBe('passed');
  expect(slow.steps[1].durationMs!).toBeGreaterThan(900);

  // run-level rules win over the test's own; disabled rules do nothing
  const over = await run(tc([open(), statusIs('0 products')], [rule({ url: '**/api/shop-products.json', action: 'fail' }), rule({ url: '**/api/shop-products.json', action: 'block', disabled: true })]),
    { network: [rule({ url: '**/api/shop-products.json', action: 'mock', body: '[]' })] });
  expect(over.status, JSON.stringify(over.steps)).toBe('passed');
  expect(over.network).toHaveLength(2);
});

test('exported code carries the rules and the "must call" checks', () => {
  const code = generatePlaywrightTest(tc([open(), buy()], [
    rule({ url: '**/api/orders', method: 'POST', action: 'mock', status: 201, body: '{"id":1}', contentType: 'application/json', note: 'fake payment' }),
    rule({ url: '/track/', action: 'watch', expectCalled: true }),
    rule({ url: '**/*hotjar.com/**', action: 'block' }),
    rule({ url: '**/slow', action: 'delay', delayMs: 500, disabled: true }),
  ]));
  expect(code).toContain(`await page.context().route('**/api/orders', async (route) => { // fake payment`);
  expect(code).toContain(`    if (route.request().method() !== 'POST') return route.fallback();`);
  expect(code).toContain(`    await route.fulfill({ status: 201, contentType: 'application/json', body: '{"id":1}' });`);
  expect(code).toContain('await page.context().route(/track/, async (route) => {');
  expect(code).toContain("await route.abort('blockedbyclient');");
  expect(code).not.toContain('**/slow');
  expect(code).toMatch(/let calls2 = 0;[\s\S]*calls2\+\+;[\s\S]*expect\(calls2, 'a request matching \/track\/'\)\.toBeGreaterThan\(0\);\n\}\);\n$/);
});

async function api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => undefined) as T };
}

test('studio API: rules are validated on save, applied on runs, and reported per rule', async () => {
  const t = (await api<TestCase>('POST', '/api/tests', { name: 'Shop', actions: [open(), statusIs('0 products')] })).json;
  expect((await api('PUT', `/api/tests/${t.id}`, { network: [{ url: '', action: 'block' }] })).status).toBe(400);
  expect((await api('POST', '/api/tests', { name: 'x', network: [{ url: 'a', action: 'zap' }] })).status).toBe(400);
  const saved = await api<TestCase>('PUT', `/api/tests/${t.id}`, { network: [{ id: 'empty', url: '**/api/shop-products.json', action: 'mock', body: '[]' }] });
  expect(saved.json.network).toEqual([{ id: 'empty', url: '**/api/shop-products.json', action: 'mock', status: 200, body: '[]', contentType: 'application/json' }]);
  const r = await api('POST', `/api/tests/${t.id}/run`, { options: { stepTimeoutMs: 3000, stepRetries: 0, screenshots: 'off' } });
  let e: Execution | undefined;
  for (let i = 0; i < 100; i++) { e = (await api<Execution>('GET', `/api/executions/${r.json.executionId}`)).json; if (e.status !== 'running' && e.status !== 'queued') break; await new Promise((x) => setTimeout(x, 100)); }
  expect(e!.status).toBe('passed');
  expect(e!.network).toEqual([expect.objectContaining({ ruleId: 'empty', hits: 1 })]);
  expect((await api('POST', `/api/tests/${t.id}/run`, { options: { network: [{ url: 'x', action: 'fail', status: 200 }] } })).status).toBe(400);
  expect(Object.keys((await api('GET', '/api/network/presets')).json)).toEqual(['trackers', 'serverError', 'empty', 'slow']);
});

test('CI: --block for every test, rules from the test file, bad rules are configuration errors', async () => {
  const dir = path.join(TMP, 'network-cli');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'shop.json');
  writeFileSync(file, JSON.stringify({ ...tc([open(), statusIs('Could not load products (Failed to fetch)')], [rule({ id: 'watch', url: '**/api/track*', action: 'watch', expectCalled: true })]), id: 'shop' }));
  const cli = async (args: string[]) => {
    const out: string[] = [];
    const code = await main(args, { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH } });
    return { code, out: out.join('\n') };
  };
  const reportDir = path.join(dir, 'report');
  const ok = await cli(['run', file, '--block', '**/api/shop-products.json', '--block', 'trackers', '--report-dir', reportDir, '--step-timeout', '3']);
  expect(ok.code, ok.out).toBe(0);
  const res = JSON.parse(readFileSync(path.join(reportDir, 'results.json'), 'utf8')) as RunReport;
  const net = res.tests[0].attempts[0].network!;
  expect(net.find((n) => n.ruleId === 'watch')!.hits).toBe(1);
  expect(net.find((n) => n.url === '**/api/shop-products.json')!.hits).toBe(1);
  expect(net.length).toBe(2 + NETWORK_PRESETS.trackers.rules.length);
  expect((await cli(['run', file, '--block', '/[/'])).code).toBe(2);
  writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ ...tc([open()], [{ id: 'x', url: '', action: 'block' }]), id: 'bad' }));
  const bad = await cli(['run', path.join(dir, 'bad.json')]);
  expect(bad.code).toBe(2);
  expect(bad.out).toMatch(/which URLs/);
});

test('Network page: add a ready-made rule set and a fake answer, save, run, see the hits', async ({ page }) => {
  test.setTimeout(60_000);
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const t = (await api<TestCase>('POST', '/api/tests', { name: 'Shop page', actions: [open(), statusIs('0 products')] })).json;
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(base + '/');
  await page.getByTestId('test-select').selectOption(t.id);
  await page.getByTestId('nav-network').click();
  await expect(page.getByTestId('network-empty')).toBeVisible();
  await page.getByTestId('preset-trackers').click();
  await page.getByTestId('rule-add').click();
  const last = page.getByTestId('network-rule').last();
  await last.getByTestId('rule-url').fill('**/api/shop-products.json');
  await last.getByTestId('rule-action').selectOption('mock');
  await last.getByTestId('rule-body').fill('[]');
  await last.getByTestId('rule-expect').check();
  await page.getByTestId('network-save').click();
  await expect(page.getByTestId('network-notice')).toContainText('Saved');
  expect((await api<TestCase>('GET', `/api/tests/${t.id}`)).json.network).toHaveLength(NETWORK_PRESETS.trackers.rules.length + 1);

  await page.getByTestId('nav-studio').click();
  await page.getByTestId('run').click();
  await expect.poll(async () => server.store.listExecutions(t.id)[0]?.status, { timeout: 30_000 }).toBe('passed');
  await page.getByTestId('nav-network').click();
  await expect(page.getByTestId('network-rule').last().getByTestId('rule-hits')).toHaveText('1 request');
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/network.png') });
});
