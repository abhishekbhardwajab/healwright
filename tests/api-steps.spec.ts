/**
 * API steps: JSON paths and checks, requests in the page's cookie session,
 * secrets that never leak, values passed to later steps, codegen run by the
 * real Playwright Test runner, the CLI report, run history and the studio UI.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { bootServer, ROOT, TMP } from './helpers.js';
import { evaluate, extractValue, jsonPath, isMissing, type ApiResponseView } from '../src/api/checks.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { SecretVault } from '../src/recorder/secrets.js';
import { generatePlaywrightTest } from '../src/codegen/playwright.js';
import { runFromExecution } from '../src/insights/history.js';
import { main } from '../src/cli/main.js';
import type { Action, ApiAction, Execution, TestCase } from '../src/model/actions.js';

const DIR = path.join(TMP, 'api-steps');
let ctx: Awaited<ReturnType<typeof bootServer>>;
let api: HttpServer;
let apiBase: string;
const seen: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];

test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  ctx = await bootServer('api-steps');
  // A small app API: login sets a cookie, /me needs it, /orders echoes the JSON body, /token needs a bearer token.
  api = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const json = (status: number, v: unknown, h: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req-42', ...h }); res.end(JSON.stringify(v)); };
      if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=abc123; Path=/' }); return res.end('<title>App</title><h1>App</h1>'); }
      if (req.url === '/me') return /sid=abc123/.test(req.headers.cookie ?? '') ? json(200, { user: { name: 'Ada', roles: ['admin', 'qa'] } }) : json(401, { error: 'signed out' });
      if (req.url === '/orders' && req.method === 'POST') { const o = JSON.parse(body || '{}'); return json(201, { id: 'ord-7', quantity: o.quantity, items: [{ sku: 'boots' }] }, { location: '/orders/ord-7' }); }
      if (req.url === '/orders/ord-7') return json(200, { id: 'ord-7', status: 'paid' });
      if (req.url === '/token') return req.headers.authorization === 'Bearer t0p-s3cret-token' ? json(200, { ok: true, echo: req.headers.authorization }) : json(403, { ok: false });
      if (req.url === '/form' && req.method === 'POST') return json(200, { got: Object.fromEntries(new URLSearchParams(body)) });
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope');
    });
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  apiBase = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});
test.afterAll(async () => { await ctx.server.close(); api.close(); });

const meta = { url: '' };
const nav = (url: string): Action => ({ id: 'nav', type: 'navigate', url, timestamp: 0, pageAlias: 'page', metadata: meta } as Action);
const call = (id: string, request: ApiAction['request'], asserts: ApiAction['asserts'] = [], extract?: ApiAction['extract']): ApiAction =>
  ({ id, type: 'api', request, asserts, extract, timestamp: 0, pageAlias: 'page', metadata: meta });
const tc = (actions: Action[], name = 'API flow'): TestCase => ({ id: 'api-' + name.replace(/\W/g, ''), name, projectId: 'default', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: { qty: '2' }, actions });
const run = (t: TestCase, vault?: SecretVault) => new ReplayEngine(t, { stepRetries: 0, screenshots: 'off', stepTimeoutMs: 5000 }, { artifactsDir: path.join(DIR, 'artifacts'), vault }).run();

const view = (json: unknown, extra: Partial<ApiResponseView> = {}): ApiResponseView => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(json), json, isJson: true, durationMs: 40, ...extra });

test('JSON paths and every check operator', () => {
  const body = { data: { items: [{ id: 7, tags: ['a', 'b'] }], 'odd key': true, none: null }, n: 3 };
  expect(jsonPath(body, 'data.items[0].id')).toBe(7);
  expect(jsonPath(body, '$.data.items.length')).toBe(1);
  expect(jsonPath(body, "data['odd key']")).toBe(true);
  expect(jsonPath(body, '')).toBe(body);
  expect(isMissing(jsonPath(body, 'data.nope.x'))).toBe(true);
  const r = view(body);
  const ok = (c: Parameters<typeof evaluate>[0]) => evaluate(c, r).ok;
  expect(ok({ kind: 'status', op: 'equals', expected: '200' })).toBe(true);
  expect(ok({ kind: 'status', op: 'matches', expected: '^2\\d\\d$' })).toBe(true);
  expect(ok({ kind: 'json', path: 'n', op: 'equals', expected: '3' })).toBe(true); // number, not "3" text only
  expect(ok({ kind: 'json', path: 'data.items[0]', op: 'equals', expected: '{"id":7,"tags":["a","b"]}' })).toBe(true);
  expect(ok({ kind: 'json', path: 'data.items[0].tags', op: 'contains', expected: 'b' })).toBe(true);
  expect(ok({ kind: 'json', path: 'data.items[0].tags', op: 'length', expected: '2' })).toBe(true);
  expect(ok({ kind: 'json', path: 'data.none', op: 'notExists' })).toBe(true);
  expect(ok({ kind: 'json', path: 'data.items', op: 'exists' })).toBe(true);
  expect(ok({ kind: 'json', path: 'n', op: 'greaterThan', expected: '2' })).toBe(true);
  expect(ok({ kind: 'time', op: 'lessThan', expected: '1000' })).toBe(true);
  expect(ok({ kind: 'header', path: 'Content-Type', op: 'contains', expected: 'json' })).toBe(true);
  expect(ok({ kind: 'body', op: 'notContains', expected: 'error' })).toBe(true);
  const bad = evaluate({ kind: 'json', path: 'data.items[0].id', op: 'equals', expected: '8' }, r);
  expect(bad).toEqual({ ok: false, actual: '7', label: 'json data.items[0].id is 8' });
  expect(evaluate({ kind: 'status', op: 'matches', expected: '(' }, r).ok).toBe(false);
  expect(extractValue({ variable: 'id', from: 'json', path: 'data.items[0].id' }, r)).toBe('7');
  expect(extractValue({ variable: 'x', from: 'json', path: 'missing' }, r)).toBeUndefined();
});

test('replay: cookie session, JSON body with variables, checks, and values passed to later steps', async () => {
  seen.length = 0;
  const t = tc([
    nav(`${apiBase}/page`),
    call('me', { method: 'GET', url: `${apiBase}/me` }, [{ kind: 'status', op: 'equals', expected: '200' }, { kind: 'json', path: 'user.roles', op: 'contains', expected: 'qa' }]),
    call('order', { method: 'POST', url: `${apiBase}/orders`, body: '{"quantity": ${qty}}' }, [{ kind: 'status', op: 'equals', expected: '201' }, { kind: 'json', path: 'quantity', op: 'equals', expected: '2' }, { kind: 'header', path: 'location', op: 'equals', expected: '/orders/ord-7' }],
      [{ variable: 'orderId', from: 'json', path: 'id' }]),
    call('get', { method: 'GET', url: `${apiBase}/orders/\${orderId}` }, [{ kind: 'json', path: 'status', op: 'equals', expected: 'paid' }, { kind: 'json', path: 'id', op: 'equals', expected: '${orderId}' }]),
    call('anon', { method: 'GET', url: `${apiBase}/me`, withCookies: false }, [{ kind: 'status', op: 'equals', expected: '401' }]),
    call('form', { method: 'POST', url: `${apiBase}/form`, body: 'a=1&b=two', bodyType: 'form' }, [{ kind: 'json', path: 'got.b', op: 'equals', expected: 'two' }]),
  ]);
  const ex = await run(t);
  expect(ex.status, ex.steps.map((s) => `${s.index}: ${s.error ?? ''}`).join('\n')).toBe('passed');
  expect(ex.steps[2].api).toMatchObject({ method: 'POST', status: 201, extracted: { orderId: 'ord-7' } });
  expect(ex.steps[3].api?.url).toBe(`${apiBase}/orders/ord-7`);
  expect(ex.steps[1].api?.checks.every((c) => c.ok)).toBe(true);
  const post = seen.find((s) => s.url === '/orders')!;
  expect(JSON.parse(post.body)).toEqual({ quantity: 2 });
  expect(post.headers['content-type']).toBe('application/json');
  expect(seen.filter((s) => s.url === '/me').map((s) => s.headers.cookie ?? null)).toEqual(['sid=abc123', null]);
});

test('replay: failed checks say what was expected and what came back; no checks means status < 400', async () => {
  const ex = await run(tc([
    call('c1', { method: 'GET', url: `${apiBase}/me` }, [{ kind: 'status', op: 'equals', expected: '200' }, { kind: 'json', path: 'user.name', op: 'equals', expected: 'Ada' }]),
  ], 'failing'));
  expect(ex.status).toBe('failed');
  expect(ex.steps[0].error).toBe('API checks failed: status is 200 (got 401); json user.name is Ada (got (missing))');
  expect(ex.steps[0].api?.body).toContain('signed out');
  const none = await run(tc([call('c2', { method: 'GET', url: `${apiBase}/nothing` })], 'nochecks'));
  expect(none.steps[0].error).toMatch(/status < 400 \(no checks set\) \(got 404\)/);
  // Only http(s) URLs, as for navigation.
  const file = await run(tc([call('c3', { method: 'GET', url: 'file:///etc/hostname' })], 'file'));
  expect(file.steps[0].error).toMatch(/http/i);
});

test('secrets: ${secret.NAME} comes from the environment and is masked in results, logs and errors', async () => {
  process.env.HW_TEST_API_TOKEN = 't0p-s3cret-token';
  try {
    const ex = await run(tc([
      call('tok', { method: 'GET', url: `${apiBase}/token`, headers: { Authorization: 'Bearer ${secret.HW_TEST_API_TOKEN}' } }, [{ kind: 'json', path: 'ok', op: 'equals', expected: 'true' }, { kind: 'json', path: 'echo', op: 'equals', expected: 'nope' }]),
    ], 'secret'));
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer t0p-s3cret-token');
    const dump = JSON.stringify(ex);
    expect(dump).not.toContain('t0p-s3cret-token');
    expect(ex.steps[0].error).toContain('got Bearer ••••••');
  } finally { delete process.env.HW_TEST_API_TOKEN; }
  const missing = await run(tc([call('m', { method: 'GET', url: `${apiBase}/token`, headers: { Authorization: 'Bearer ${secret.HW_NOT_SET_ANYWHERE}' } })], 'missingsecret'));
  expect(missing.steps[0].error).toMatch(/Secret HW_NOT_SET_ANYWHERE is not available/);
});

test('codegen: API steps become page.request calls and expect()s, and the spec passes in Playwright Test', async () => {
  test.setTimeout(120_000);
  const t = tc([
    nav(`${apiBase}/page`),
    call('me', { method: 'GET', url: `${apiBase}/me` }, [{ kind: 'status', op: 'equals', expected: '200' }, { kind: 'json', path: 'user.roles', op: 'contains', expected: 'qa' }]),
    call('order', { method: 'POST', url: `${apiBase}/orders`, body: '{"quantity": ${qty}}' }, [{ kind: 'status', op: 'equals', expected: '201' }, { kind: 'json', path: 'items[0].sku', op: 'equals', expected: 'boots' }], [{ variable: 'orderId', from: 'json', path: 'id' }]),
    call('get', { method: 'GET', url: `${apiBase}/orders/\${orderId}`, headers: { 'X-Token': '${secret.HW_GEN_TOKEN}' } }, [{ kind: 'json', path: 'status', op: 'matches', expected: '^pa' }]),
  ], 'codegen api');
  const code = generatePlaywrightTest(t);
  expect(code).toContain(`const resme = await page.request.fetch('${apiBase}/me', { method: 'GET' });`);
  expect(code).toContain("expect(resmeJson?.user?.roles).toContain('qa');");
  expect(code).toContain(`headers: { 'content-type': 'application/json' }, data: \`{"quantity": \${testData.qty}}\``);
  expect(code).toContain('const orderId = String(resorderJson?.id);');
  expect(code).toContain('`' + apiBase + "/orders/${orderId}`");
  expect(code).toContain("'X-Token': `${process.env.HW_GEN_TOKEN ?? ''}`");
  // Its own folder: the shared generated-specs folder is run by another test while this API server may be gone.
  const gen = path.join(DIR, 'generated');
  mkdirSync(gen, { recursive: true });
  writeFileSync(path.join(gen, 'api.spec.ts'), code);
  writeFileSync(path.join(gen, 'playwright.config.ts'), `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: '.', timeout: 30000, reporter: [['json', { outputFile: 'report.json' }]], use: { trace: 'off' } });\n`);
  const env: Record<string, string> = { HW_GEN_TOKEN: 'abc' };
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(TEST_|PW_TEST|PLAYWRIGHT_TEST|TEST_WORKER)/.test(k)) env[k] = v;
  const r = await new Promise<{ code: number; stderr: string }>((resolve) => execFile(process.execPath, [path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', path.join(gen, 'playwright.config.ts')], { cwd: ROOT, env: { ...env, HW_GEN_TOKEN: 'abc' }, timeout: 90_000 },
    (err, _o, stderr) => resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, stderr })));
  const report = JSON.parse(readFileSync(path.join(gen, 'report.json'), 'utf8'));
  expect(r.code, r.stderr + JSON.stringify(report.suites?.[0]?.specs?.[0]?.tests?.[0]?.results?.[0]?.errors ?? '')).toBe(0);
  expect(report.stats.expected).toBe(1);
});

test('CLI and history: the report shows the call and its checks; history keeps the status', async () => {
  const dir = path.join(DIR, 'cli');
  mkdirSync(dir, { recursive: true });
  const t = tc([call('c1', { method: 'GET', url: `${apiBase}/me` }, [{ kind: 'status', op: 'equals', expected: '200' }])], 'cli');
  writeFileSync(path.join(dir, 'api.json'), JSON.stringify(t));
  const rep = path.join(DIR, 'cli-report');
  const out: string[] = [];
  const code = await main(['run', dir, '--report-dir', rep], { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH } });
  expect(code).toBe(1);
  const html = readFileSync(path.join(rep, 'index.html'), 'utf8');
  expect(html).toContain(`GET ${apiBase}/me`);
  expect(html).toContain('✗ status is 200');
  const results = JSON.parse(readFileSync(path.join(rep, 'results.json'), 'utf8'));
  const ex: Execution = results.tests[0].attempts[0];
  expect(ex.steps[0].api?.status).toBe(401);
  const rec = runFromExecution(ex, t)!;
  expect(rec.steps[0].httpStatus).toBe(401);
});

test('studio UI: add an API step, edit it, run it and read the response', async ({ page, request }) => {
  test.setTimeout(60_000);
  const base = `http://localhost:${ctx.server.port}`;
  const created: TestCase = await (await request.post(`${base}/api/tests`, { data: { ...tc([nav(`${ctx.base}/index.html`)], 'ui api'), id: undefined } })).json();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${base}/?test=${created.id}`);
  await expect(page.getByTestId('test-name')).toHaveValue('ui api');
  await page.getByTestId('add-step').click();
  await page.getByTestId('add-api').click();
  const fields = page.getByTestId('api-fields');
  await expect(fields).toBeVisible();
  await page.getByTestId('api-url').fill(`${ctx.base}/api/products.json`);
  await page.getByTestId('api-add-check').click();
  const check = page.getByTestId('api-check').nth(1);
  await check.locator('input').first().fill('products[0].name');
  await check.locator('select').nth(1).selectOption('equals');
  await check.locator('input').nth(1).fill('Trail boots');
  await page.getByRole('button', { name: 'Save step' }).click();
  await expect(page.getByTestId('step')).toHaveCount(2);
  await expect(page.getByTestId('step').nth(1)).toContainText('GET /fixtures/api/products.json and check 2 things');
  await page.getByTestId('run').click();
  const res = page.getByTestId('api-result');
  await expect(res).toContainText('200');
  await expect(res).toContainText('✓ json products[0].name is Trail boots');
  await expect(page.getByTestId('api-status')).toHaveText('HTTP 200');
  await res.locator('summary').click();
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/api-step.png') });
});
