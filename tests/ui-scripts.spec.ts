/**
 * The Script suites page: add a suite from an uploaded archive with a
 * schedule and a destination, run it, read the failing test and the output,
 * and edit it. Uses the local executor and Node's built-in test runner.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { packTar } from '../src/scripts/archive.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let base: string;
let hook: HttpServer;
const hits: any[] = [];

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  hook = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { try { hits.push(JSON.parse(b)); } catch { /* */ } res.end('ok'); }); });
  await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
  const hookPort = (hook.address() as { port: number }).port;
  const dataDir = path.join(TMP, 'data-ui-scripts');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({
    port: 0, dataDir, ai: null, rateLimit: false, grid: false,
    integrations: { allowedHosts: [`127.0.0.1:${hookPort}`], retryDelaysMs: [10] },
    scripts: { executor: 'local', tickMs: 0 },
  });
  base = `http://localhost:${server.port}`;
  await fetch(`${base}/api/workspaces/default/integrations`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'webhook', name: 'QA bot', events: ['test.failed'], secrets: { url: `http://127.0.0.1:${hookPort}/hook` } }),
  });
});
test.afterAll(async () => { await server?.close(); await new Promise((r) => hook?.close(r)); });

test('add a suite, schedule it, send results somewhere, run it and read why it failed', async ({ page }) => {
  const dir = path.join(TMP, 'ui-scripts-upload');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, 'shop-tests.tgz');
  writeFileSync(archive, gzipSync(packTar([
    { path: 'shop-tests/tests/cart.test.mjs', data: "import test from 'node:test'; import assert from 'node:assert';\ntest('adds an item', () => assert.ok(true));\ntest('applies the coupon', () => assert.equal(90, 80, 'total after SAVE10 should be 80'));\n" },
  ])));

  await page.setViewportSize({ width: 1400, height: 1000 });
  await page.goto(`${base}/#/scripts`);
  await expect(page.getByTestId('scripts-empty')).toBeVisible();
  await page.getByTestId('new-suite').click();
  await page.getByTestId('suite-manual').click();
  const ed = page.getByTestId('suite-editor');
  await ed.getByTestId('suite-name').fill('Shop regression');
  await ed.getByTestId('suite-runtime').selectOption('node');
  await ed.getByTestId('suite-file').setInputFiles(archive);
  await ed.getByTestId('suite-setup').fill('');
  await ed.getByTestId('suite-command').fill('mkdir -p results && node --test --test-reporter=junit --test-reporter-destination=results/junit.xml tests/*.test.mjs');
  await ed.getByTestId('suite-results').fill('results/*.xml');
  await ed.getByTestId('suite-secrets').fill('SHOP_PASSWORD=hunter2-secret');
  await ed.getByRole('button', { name: '+ Every weekday 07:00' }).click();
  await expect(ed.getByTestId('suite-schedules')).toContainText('Every weekday at 07:00');
  await ed.getByTestId('notify-pick').check();
  await ed.getByLabel('When QA bot hears about runs').selectOption('failure');
  await ed.getByTestId('save-suite').click();
  await expect(page.getByTestId('suite-editor')).toBeHidden();

  const card = page.getByTestId('suite-card');
  await expect(card).toContainText('Shop regression');
  await expect(card).toContainText('Every weekday at 07:00');
  await expect(card).toContainText('QA bot');
  await expect(card).toContainText('shop-tests.tgz (1 files)');

  await card.getByTestId('run-suite').click();
  await expect(page.getByTestId('script-run-detail')).toBeVisible();
  await expect(page.getByTestId('script-run-row').first().getByTestId('script-run-status')).toHaveText('Failed', { timeout: 20_000 });
  const tests = page.getByTestId('run-tests');
  await expect(tests).toContainText('applies the coupon');
  await expect(tests).toContainText('total after SAVE10 should be 80');
  await page.getByTestId('run-log-tab').click();
  await expect(page.getByTestId('run-log')).toContainText('$ mkdir -p results');
  await expect(card.getByTestId('script-run-status')).toHaveText('Failed');
  await expect.poll(() => hits.filter((h) => h.kind === 'suite.run').length).toBe(1);
  expect(hits.find((h) => h.kind === 'suite.run').suite).toMatchObject({ suiteName: 'Shop regression', status: 'failed', totals: { passed: 1, failed: 1 } });
  await page.screenshot({ path: path.join(TMP, 'ui-scripts.png') });

  // Edit: secrets are shown by name only, never by value.
  await card.getByTestId('edit-suite').click();
  await expect(page.getByTestId('suite-editor')).toContainText('set: SHOP_PASSWORD');
  await expect(page.getByTestId('suite-editor')).not.toContainText('hunter2');
  await page.getByTestId('schedule-cron').fill('0 7 * * 9');
  await page.getByTestId('save-suite').click();
  await expect(page.getByTestId('suite-error')).toContainText('day of week');
});

test('choose a project, see what was found, add and run it without filling in a form', async ({ page }) => {
  const dir = path.join(TMP, 'ui-scripts-import');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, 'basket.tgz');
  // A stand-in for mocha that writes the same XML, so nothing is downloaded.
  writeFileSync(archive, gzipSync(packTar([
    { path: 'basket/package.json', data: JSON.stringify({ scripts: { test: 'mocha test' }, devDependencies: { mocha: 'file:./mocha' } }) },
    { path: 'basket/mocha/package.json', data: JSON.stringify({ name: 'mocha', version: '1.0.0', bin: { mocha: 'run.js' } }) },
    { path: 'basket/mocha/run.js', data: "#!/usr/bin/env node\nconst fs = require('fs'); fs.mkdirSync('results', { recursive: true });\nfs.writeFileSync('results/junit.xml', '<testsuite name=\"Basket\" tests=\"1\"><testcase classname=\"Basket\" name=\"adds ' + process.env.ITEM + '\" time=\"0.1\"/></testsuite>');\nconsole.log('password ' + process.env.SHOP_PASSWORD);\n", mode: 0o755 },
    { path: 'basket/test/basket.js', data: 'process.env.ITEM; process.env.SHOP_PASSWORD;' },
  ])));
  await page.goto(`${base}/#/scripts`);
  await page.getByTestId('new-suite').click();
  await page.getByTestId('import-file').setInputFiles(archive);
  const suite = page.getByTestId('import-suite');
  await expect(suite).toHaveCount(1);
  await expect(suite).toContainText('basket: Mocha tests');
  // Everything opened up still fits a phone.
  await page.getByTestId('import-variables').locator('summary').click();
  await suite.locator('summary').click();
  await expect(page.getByTestId('import-command')).toHaveValue(/^npm run test -- --reporter xunit/);
  await page.setViewportSize({ width: 375, height: 667 });
  expect(await page.getByRole('dialog').evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByLabel('ITEM').fill('apples');
  await page.getByLabel('SHOP_PASSWORD').fill('hunter3-secret');
  await expect(page.getByLabel('SHOP_PASSWORD')).toHaveAttribute('type', 'password');
  await page.getByTestId('import-run').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('run-tests')).toContainText('adds apples', { timeout: 60_000 });
  await expect(page.getByTestId('script-run-row').first().getByTestId('script-run-status')).toHaveText('Passed');
  await page.getByTestId('run-log-tab').click();
  await expect(page.getByTestId('run-log')).toContainText('password ••••');
});

test('a link that is not a repository says what to paste, and the form keeps the link', async ({ page }) => {
  await page.goto(`${base}/#/scripts`);
  await page.getByTestId('new-suite').click();
  await page.getByTestId('import-url').fill('my tests');
  await page.getByTestId('import-look').click();
  await expect(page.getByTestId('import-error')).toContainText('does not look like a repository link');
  await page.getByTestId('import-url').fill('https://github.com/acme/shop-tests');
  await page.getByTestId('suite-manual').click();
  await expect(page.getByTestId('suite-git-url')).toHaveValue('https://github.com/acme/shop-tests');
});

test('the page is hidden when script suites are off', async ({ page }) => {
  const dataDir = path.join(TMP, 'data-ui-scripts-off');
  rmSync(dataDir, { recursive: true, force: true });
  const off = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: false, scripts: false });
  try {
    await page.goto(`http://localhost:${off.port}/#/runs`);
    await expect(page.getByTestId('nav-runs')).toBeVisible();
    await expect(page.getByTestId('nav-scripts')).toHaveCount(0);
  } finally { await off.close(); }
});
