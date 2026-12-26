/**
 * Generated test data and data-driven runs: the generators, CSV rows, real
 * replays against an app that rejects duplicate sign-ups, the CLI (rows,
 * --data-rows, --seed) and the exported Playwright code.
 */
import { test, expect } from '@playwright/test';
import { createServer, type Server as HttpServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { TMP, ROOT } from './helpers.js';
import { createDataContext, formatDate, interpolate, isGenerator, GENERATORS } from '../src/data/generators.js';
import { parseCsv, normalizeRows, rowLabel } from '../src/data/csv.js';
import { loadRowsFile } from '../src/data/rows.js';
import { expandDataRows } from '../src/ci/runner.js';
import { ReplayEngine } from '../src/replay/ReplayEngine.js';
import { generatePlaywrightTest } from '../src/codegen/playwright.js';
import { main } from '../src/cli/main.js';
import type { Action, TestCase } from '../src/model/actions.js';
import type { RunReport } from '../src/ci/types.js';

const DIR = path.join(TMP, 'data');

test('generators: fresh per seed, stable within a run, #key for a second value, one person per key', () => {
  const now = new Date(2026, 11, 4, 9, 30);
  const a = createDataContext('seed-a', now);
  const email = a.generate('fake.email')!;
  expect(email).toMatch(/^[a-z]+\.[a-z]+\.[a-z0-9]{6}@example\.com$/);
  expect(a.generate('fake.email')).toBe(email); // same expression, same value
  expect(a.generate('fake.email#manager')).not.toBe(email);
  const first = a.generate('fake.firstName')!.normalize('NFD').replace(/[^\w]/g, '').toLowerCase();
  expect(email.startsWith(first + '.')).toBe(true); // name and email belong together
  expect(createDataContext('seed-a', now).generate('fake.email')).toBe(email); // reproducible
  expect(createDataContext('seed-b', now).generate('fake.email')).not.toBe(email);
  // adding another expression does not change existing values
  const b = createDataContext('seed-a', now);
  b.generate('random.int:1:6');
  expect(b.generate('fake.email')).toBe(email);

  expect(a.generate('unique')).toMatch(/^[a-z0-9]{8}$/);
  expect(a.generate('uuid')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(a.generate('date')).toBe('2026-12-04');
  expect(a.generate('date:+3d:DD/MM/YYYY')).toBe('07/12/2026');
  expect(a.generate('date:-1m')).toBe('2026-11-04');
  expect(a.generate('date:+1y:YYYY')).toBe('2027');
  expect(a.generate('timestamp')).toBe(String(now.getTime()));
  for (let i = 0; i < 30; i++) {
    const v = Number(createDataContext(`s${i}`).generate('random.int:5:7'));
    expect(v >= 5 && v <= 7).toBe(true);
  }
  expect(a.generate('random.digits:6')).toMatch(/^\d{6}$/);
  expect(['red', 'green']).toContain(a.generate('random.pick:red|green'));
  expect(a.generate('fake.password')).toMatch(/^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[!@#$%^&*]).{12}$/);
  expect(a.generate('fake.phone')).toMatch(/-555-01\d\d$/);
  expect(a.generate('random.int:9:1')).toBeUndefined();
  expect(a.generate('nope')).toBeUndefined();
  expect(Object.keys(a.values)).toContain('fake.email#manager');

  expect(interpolate('Hi ${fake.firstName}, ${user} ${nope} ${fake.email}', { user: 'bob', 'fake.email': 'override@x.test' }, a))
    .toBe(`Hi ${a.generate('fake.firstName')}, bob \${nope} override@x.test`);
  expect(isGenerator('fake.email#2')).toBe(true);
  expect(isGenerator('email')).toBe(false);
  expect(GENERATORS.length).toBeGreaterThan(20);
  expect(formatDate(new Date(2026, 0, 2, 3, 4), 'DD.MM.YYYY HH:mm')).toBe('02.01.2026 03:04');
});

test('CSV and JSON rows: quoting, limits, labels', async () => {
  const rows = parseCsv('﻿role,email,note\r\nadmin,a@x.test,"says ""hi"", then\nleaves"\nviewer,${fake.email},\n\n');
  expect(rows).toEqual([{ role: 'admin', email: 'a@x.test', note: 'says "hi", then\nleaves' }, { role: 'viewer', email: '${fake.email}', note: '' }]);
  expect(parseCsv('a;b\n1;2')).toEqual([{ a: '1', b: '2' }]); // semicolon CSV from European Excel
  expect(() => parseCsv('a b,c\n1,2')).toThrow(/header names/);
  expect(() => normalizeRows(Array.from({ length: 501 }, () => ({})))).toThrow(/limit is 500/);
  expect(() => normalizeRows({ rows: [] })).toThrow(/list of objects/);
  expect(normalizeRows([{ n: 5, 'bad key!': 'x' }])).toEqual([{ n: '5' }]);
  expect(rowLabel({ role: 'admin', label: 'Site admin' }, 0)).toBe('row 1: Site admin');
  expect(rowLabel({ role: 'admin' }, 1)).toBe('row 2: admin');
  mkdirSync(DIR, { recursive: true });
  writeFileSync(path.join(DIR, 'rows.json'), JSON.stringify({ rows: [{ a: 1 }] }));
  expect((await loadRowsFile(path.join(DIR, 'rows.json'))).rows).toEqual([{ a: '1' }]);
  const t = { test: { id: 't', dataRows: [{ a: '1' }, { a: '2' }] } as unknown as TestCase, source: 'x' };
  expect(expandDataRows([t]).map((x) => x.dataRow)).toEqual([0, 1]);
  expect(expandDataRows([t], [{ a: '9' }]).map((x) => x.test.dataRows)).toEqual([[{ a: '9' }]]);
  expect(expandDataRows([{ test: { id: 'u' } as TestCase, source: 'y' }])[0].dataRow).toBeUndefined();
});

// ------------------------------------------------------------ real replays

let app: HttpServer;
let base: string;
const users = new Set<string>();

test.beforeAll(async () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  app = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/signup') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<!doctype html><title>Sign up</title><link rel="icon" href="data:,"><h1>Sign up</h1>
<label>Email <input name="email"></label><label>Role <input name="role"></label>
<button onclick="const e=document.querySelector('[name=email]').value; fetch('/api/users?email='+encodeURIComponent(e),{method:'POST'}).then(r=>r.json()).then(j=>document.querySelector('#msg').textContent=j.message)">Create</button><p id="msg"></p>`);
    }
    if (url.pathname === '/api/users') {
      const email = url.searchParams.get('email') ?? '';
      const dup = users.has(email);
      users.add(email);
      res.writeHead(dup ? 409 : 201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ message: dup ? `${email} already exists` : `Welcome ${email}` }));
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise((r) => app.close(r)); });

let n = 0;
const step = (a: Partial<Action> & { type: Action['type'] }): Action => ({ id: `d${++n}`, timestamp: 0, pageAlias: 'page', metadata: { url: `${base}/signup` }, ...a } as Action);
const input = (name: string) => ({ tagName: 'INPUT', selectors: [{ strategy: 'label' as const, value: name, score: 80 }] });
const signup = (email: string, extra: Partial<TestCase> = {}): TestCase => ({
  id: 'signup', name: 'Sign up', projectId: 'p', createdAt: 0, updatedAt: 0, viewport: { width: 800, height: 600 }, variables: {},
  actions: [
    step({ type: 'navigate', url: `${base}/signup` }),
    step({ type: 'fill', target: input('Email'), value: email }),
    step({ type: 'click', target: { tagName: 'BUTTON', role: 'button', accessibleName: 'Create', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Create' }, score: 90 }] } }),
    step({ type: 'assert', target: { tagName: 'P', selectors: [{ strategy: 'css', value: '#msg', score: 50 }] }, assertion: { kind: 'containsText', expected: `Welcome ${email}` } }),
  ],
  ...extra,
});
const run = (t: TestCase, o: { seed?: string; dataRow?: number } = {}) =>
  new ReplayEngine(t, { stepTimeoutMs: 3000, stepRetries: 0, screenshots: 'off', ...o }, { artifactsDir: path.join(DIR, 'artifacts') }).run();

test('replay: a hard-coded email passes once then clashes; ${fake.email} passes every time and can be reproduced', async () => {
  expect((await run(signup('ab@example.com'))).status).toBe('passed');
  expect((await run(signup('ab@example.com'))).status).toBe('failed'); // the everyday problem

  const t = signup('${fake.email}');
  const r1 = await run(t);
  const r2 = await run(t);
  expect([r1.status, r2.status]).toEqual(['passed', 'passed']);
  const e1 = r1.data!.generated['fake.email'];
  expect(e1).toMatch(/@example\.com$/);
  expect(r2.data!.generated['fake.email']).not.toBe(e1);
  expect(r1.data!.seed).toMatch(/^\w+$/);
  // Same seed, same values: here the app now says the user exists, exactly like the original failure would.
  const again = await run(t, { seed: r1.data!.seed });
  expect(again.data!.generated['fake.email']).toBe(e1);
  expect(again.status).toBe('failed');
});

test('replay: data rows feed ${columns}; a missing row fails clearly', async () => {
  // Row values may use generators too.
  const t = signup('${email}', { dataRows: [{ email: `row1.${Date.now()}@example.com` }, { email: 'row2.${unique}@example.com', label: 'second' }] });
  const r = await run(t, { dataRow: 1 });
  expect(r.status).toBe('passed');
  expect(r.data).toMatchObject({ row: 1, rowLabel: 'row 2: second' });
  expect(r.data!.generated.unique).toMatch(/^[a-z0-9]{8}$/);
  expect(r.logs.some((l) => l.message === 'Using data row 2: second')).toBe(true);
  const bad = await run(t, { dataRow: 5 });
  expect(bad.status).toBe('failed');
  expect(bad.logs.map((l) => l.message).join('\n')).toContain('Data row 6 does not exist; the test has 2 row(s)');
});

test('CLI: one result per row, --data-rows overrides, --seed reproduces, --list counts runs', async () => {
  const src = path.join(DIR, 'suite');
  mkdirSync(src, { recursive: true });
  const stamp = Date.now();
  writeFileSync(path.join(src, 'signup.json'), JSON.stringify(signup('${email}', { dataRows: [{ email: `a.${stamp}@example.com`, label: 'admin' }, { email: `b.${stamp}@example.com` }] })));
  const out: string[] = [];
  const cli = (args: string[]) => main(args, { out: (s) => out.push(s), err: (s) => out.push(s), cwd: ROOT, env: { PATH: process.env.PATH } });

  expect(await cli(['run', src, '--list'])).toBe(0);
  expect(out.join('\n')).toContain('1 test(s), 2 run(s) with data rows');

  out.length = 0;
  expect(await cli(['run', src, '--report-dir', path.join(DIR, 'r1'), '--seed', 'fixed-1'])).toBe(0);
  expect(out.join('\n')).toContain('as 2 data-driven run(s)');
  expect(out.join('\n')).toContain('data seed fixed-1');
  const r1 = JSON.parse(readFileSync(path.join(DIR, 'r1/results.json'), 'utf8')) as RunReport;
  expect(r1.tests.map((t) => [t.testId, t.name, t.outcome])).toEqual([
    ['signup#1', 'Sign up [row 1: admin]', 'passed'],
    ['signup#2', `Sign up [row 2: b.${stamp}@example.com]`, 'passed'],
  ]);
  expect(r1.options.seed).toBe('fixed-1');
  expect(readFileSync(path.join(DIR, 'r1/index.html'), 'utf8')).toContain('Data seed <code>fixed-1</code>');

  // --data-rows from CSV replaces the test's own rows; generated values differ per row and per test.
  writeFileSync(path.join(src, '..', 'rows.csv'), 'email\n${fake.email}\n${fake.email}\n');
  writeFileSync(path.join(src, 'signup.json'), JSON.stringify(signup('${email}')));
  out.length = 0;
  expect(await cli(['run', src, '--report-dir', path.join(DIR, 'r2'), '--data-rows', path.join(DIR, 'rows.csv')])).toBe(0);
  const r2 = JSON.parse(readFileSync(path.join(DIR, 'r2/results.json'), 'utf8')) as RunReport;
  const emails = r2.tests.map((t) => t.attempts[0].data!.generated['fake.email']);
  expect(emails).toHaveLength(2);
  expect(new Set(emails).size).toBe(2); // no clash between rows

  // A failing run prints its seed; re-running with it gives the same values.
  out.length = 0;
  writeFileSync(path.join(src, 'signup.json'), JSON.stringify(signup('${fake.email}')));
  expect(await cli(['run', src, '--report-dir', path.join(DIR, 'r3'), '--seed', 'repro'])).toBe(0);
  expect(await cli(['run', src, '--report-dir', path.join(DIR, 'r4'), '--seed', 'repro'])).toBe(1); // same email again: 409
  expect(out.join('\n')).toContain('Generated test data used seed repro: re-run with --seed repro');
  const [r3, r4] = ['r3', 'r4'].map((d) => JSON.parse(readFileSync(path.join(DIR, d, 'results.json'), 'utf8')) as RunReport);
  expect(r4.tests[0].attempts[0].data!.generated['fake.email']).toBe(r3.tests[0].attempts[0].data!.generated['fake.email']);

  expect(await cli(['run', src, '--seed', 'bad seed!'])).toBe(2);
  expect(await cli(['run', src, '--data-rows', path.join(DIR, 'missing.csv')])).toBe(2);
});

test('exported code: generators become plain JavaScript, rows become a loop, and it runs green twice', async () => {
  const t = signup('${fake.email}', { name: 'Sign up as ${role}', variables: { plan: 'pro' } });
  t.actions.splice(2, 0, step({ type: 'fill', target: input('Role'), value: '${role}-${plan}-${date:+3d:DD/MM/YYYY}' }));
  t.dataRows = [{ role: 'admin' }, { role: 'viewer' }];
  const code = generatePlaywrightTest(t);
  expect(code).toContain("const unique = Date.now().toString(36)");
  expect(code).toContain("'fake.email': `");
  expect(code).toContain(".fill(`${generated['fake.email']}`)");
  expect(code).toContain(".fill(`${row['role']}-${testData.plan}-${generated['date:+3d:DD/MM/YYYY']}`)");
  expect(code).toContain('for (const [i, row] of rows.entries()) {');
  expect(code).toContain("toContainText(`Welcome ${generated['fake.email']}`)");
  // no rows, no generators: unchanged output
  expect(generatePlaywrightTest({ name: 'x', variables: {}, actions: [step({ type: 'fill', target: input('Email'), value: 'plain ${nope}' })] })).toContain(".fill('plain ${nope}')");

  const tc = path.join(DIR, 'generated-typecheck');
  mkdirSync(tc, { recursive: true });
  writeFileSync(path.join(tc, 'signup.spec.ts'), code);
  writeFileSync(path.join(tc, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', types: ['node'], skipLibCheck: true, typeRoots: [path.join(ROOT, 'node_modules/@types')], baseUrl: ROOT, paths: { '@playwright/test': [path.join(ROOT, 'node_modules/@playwright/test')] } }, files: ['signup.spec.ts'] }));
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', path.join(tc, 'tsconfig.json')], { stdio: 'pipe' });
  const dir = path.join(DIR, 'generated');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'signup.spec.ts'), code);
  writeFileSync(path.join(dir, 'playwright.config.ts'), `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: '.', timeout: 30000, workers: 1, reporter: [['json', { outputFile: 'report.json' }]], use: { trace: 'off' } });\n`);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(TEST_|PW_TEST|PLAYWRIGHT_TEST|TEST_WORKER)/.test(k)) env[k] = v;
  const runIt = () => new Promise<number>((resolve) => execFile(process.execPath, [path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', path.join(dir, 'playwright.config.ts')], { cwd: ROOT, env, timeout: 120_000 }, (err) => resolve(err ? 1 : 0)));
  expect(await runIt()).toBe(0);
  const report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
  expect(report.stats.expected).toBe(2); // one test per row
  expect(await runIt()).toBe(0); // fresh emails: no clash on the second run
});

test('studio: data rows editor, row picker, generated values with seed, and re-run with the same data', async ({ page: studio }) => {
  test.setTimeout(90_000);
  const { existsSync } = await import('node:fs');
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  const { bootServer } = await import('./helpers.js');
  const ctx = await bootServer('data-ui');
  try {
    const api = `http://localhost:${ctx.server.port}/api`;
    const form = `${ctx.base}/form.html`;
    const s = (a: Partial<Action> & { type: Action['type'] }) => ({ ...step(a), metadata: { url: form } });
    const created = await (await fetch(`${api}/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: 'Register a customer', variables: {},
      actions: [
        s({ type: 'navigate', url: form }),
        s({ type: 'fill', target: input('Full name'), value: '${fake.fullName}' }),
        s({ type: 'fill', target: input('Email'), value: '${fake.email}' }),
        s({ type: 'select', target: input('Country'), values: ['${country}'] }),
        s({ type: 'fill', target: input('Bio'), value: 'Plan ${plan}, joined ${date:+0d:DD/MM/YYYY}' }),
        s({ type: 'click', target: { tagName: 'BUTTON', role: 'button', accessibleName: 'Create account', selectors: [{ strategy: 'role', value: 'button', options: { name: 'Create account' }, score: 90 }] } }),
        s({ type: 'assert', target: { tagName: 'PRE', selectors: [{ strategy: 'testid', value: 'summary', score: 95 }] }, assertion: { kind: 'containsText', expected: '${fake.email}' } }),
      ],
      dataRows: [{ label: 'Canada, free', country: 'ca', plan: 'free' }, { label: 'India, pro', country: 'in', plan: 'pro' }],
    }) })).json() as TestCase;
    expect(created.dataRows).toHaveLength(2);

    await studio.setViewportSize({ width: 1500, height: 950 });
    await studio.goto(`http://localhost:${ctx.server.port}/`);
    await studio.getByTestId('test-select').selectOption(created.id);
    await studio.getByTestId('data-rows').locator('summary').click();
    await expect(studio.getByTestId('data-rows-csv')).toHaveValue('label,country,plan\nCanada, free,ca,free'.replace('Canada, free', '"Canada, free"') + '\n"India, pro",in,pro');
    await studio.getByText('Run settings', { exact: true }).click();
    await studio.getByTestId('run-data-row').selectOption('1');
    await studio.getByTestId('run').click();
    const finished = async () => {
      await expect(studio.getByTestId('results')).toBeVisible();
      await expect(studio.getByTestId('results').getByText('running…')).toHaveCount(0, { timeout: 30_000 });
      await expect(studio.getByTestId('results').getByText('passed', { exact: true }).first()).toBeVisible();
    };
    await finished();
    const data = studio.getByTestId('run-data');
    if (!(await data.evaluate((d) => (d as HTMLDetailsElement).open))) await data.locator('summary').click();
    await expect(data).toContainText('Test data: row 2: India, pro');
    await expect(data).toContainText('${fake.email}');
    const seed = await studio.getByTestId('run-seed').textContent();
    const email = (await data.locator('tr', { hasText: '${fake.email}' }).locator('td').nth(1).textContent())!;
    expect(email).toMatch(/@example\.com$/);
    await studio.screenshot({ path: path.join(ROOT, 'docs/screenshots/test-data.png') });

    await studio.getByTestId('rerun-same-data').click();
    await expect(studio.getByTestId('run-seed')).toHaveText(seed!, { timeout: 30_000 });
    await finished();
    if (!(await studio.getByTestId('run-data').evaluate((d) => (d as HTMLDetailsElement).open))) await studio.getByTestId('run-data').locator('summary').click();
    await expect(studio.getByTestId('run-data').locator('tr', { hasText: '${fake.email}' })).toContainText(email);
  } finally {
    await ctx.server.close();
  }
});
