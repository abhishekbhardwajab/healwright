/** The Features page in the studio: what an owner sees and switches, what disappears, and what a viewer sees. */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { startServer } from '../src/server/index.js';
import { FakeAi } from './fake-ai.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let browser: Browser;
let base: string;
const SHOTS = path.join(TMP, 'shots-features');

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-ui-features');
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });
  server = await startServer({ port: 0, dataDir, ai: new FakeAi(), rateLimit: false, featureDefaults: 'recommended', scripts: { executor: 'local', tickMs: 0 } });
  base = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch();
});
test.afterAll(async () => { await browser?.close(); await server?.close(); });

test('an owner switches features and the studio follows, in every open tab', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/#/features`);
  await expect(page.getByTestId('switch-monitors')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('nav-planner')).toBeVisible();
  for (const p of ['monitors', 'scripts', 'grid', 'agents', 'readiness', 'logs', 'network', 'defects']) await expect(page.getByTestId(`nav-${p}`)).toHaveCount(0);
  await expect(page.getByTestId('switch-record')).toHaveCount(0);
  await expect(page.getByTestId('feature-record')).toContainText('Always on');
  await page.screenshot({ path: path.join(SHOTS, 'features-page.png') });
  await page.screenshot({ path: path.join(SHOTS, 'features-full.png') });

  const other = await browser.newPage();
  await other.goto(`${base}/#/monitors`);
  await expect(other.getByTestId('feature-off')).toContainText('Synthetic monitors is off');

  // On: the page appears here, and the other tab moves from "off" to the page itself.
  await page.getByRole('switch', { name: 'Synthetic monitors' }).click();
  await expect(page.getByTestId('nav-monitors')).toBeVisible();
  await expect(other.getByTestId('feature-off')).toHaveCount(0);
  await expect(other.getByTestId('nav-monitors')).toBeVisible();

  // Needs: turning on the jury brings agent testing; turning AI off leaves the jury waiting.
  await expect(page.getByTestId('feature-jury')).toContainText('also turns on AI model and AI agent testing');
  await page.getByTestId('switch-jury').click();
  await expect(page.getByTestId('nav-agents')).toBeVisible();
  await page.getByTestId('switch-ai').click();
  await expect(page.getByTestId('feature-jury-waiting')).toHaveText('Not working yet: it needs AI model.');
  await expect(page.getByTestId('nav-ai')).toHaveCount(0);

  // Off removes a page, and a bookmark to it offers to turn it back on.
  await page.getByTestId('switch-dashboard').click();
  await expect(page.getByTestId('dashboard-btn')).toHaveCount(0);
  await page.goto(`${base}/#/dashboard`);
  await expect(page.getByTestId('feature-off')).toContainText('Dashboard is off');
  await page.screenshot({ path: path.join(SHOTS, 'feature-off.png') });
  await page.getByTestId('feature-off-enable').click();
  await expect(page.getByTestId('dashboard-btn')).toBeVisible();
  await expect(page.getByTestId('feature-off')).toHaveCount(0);

  await page.goto(`${base}/#/features`);
  await page.getByTestId('features-reset').click();
  await page.getByTestId('features-reset-confirm').click();
  await expect(page.getByTestId('nav-monitors')).toHaveCount(0);
  await expect(page.getByTestId('nav-ai')).toBeVisible();
  await expect(page.getByTestId('features-reset')).toHaveCount(0);
  expect(errors).toEqual([]);
  await other.close();
  await page.close();
});

test('the recorder only offers what is on', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await page.goto(base);
  await expect(page.getByTestId('tab-ai')).toBeVisible();
  await expect(page.getByTestId('target-select')).toHaveCount(0); // phones and native apps are off by default
  await expect(page.getByTestId('new-windows-test')).toHaveCount(0);
  await page.getByText('Run settings', { exact: true }).click();
  await expect(page.getByTestId('run-browser')).toBeVisible();
  await expect(page.getByTestId('a11y-mode')).toHaveCount(0);
  await page.getByTestId('add-step').click();
  await expect(page.getByTestId('add-api')).toBeVisible();
  await page.keyboard.press('Escape');

  await fetch(`${base}/api/workspaces/default/features`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ features: { aiEdit: false, doctor: false, browsers: false, retries: false, api: false, a11y: true, phones: true, windows: true, environments: false, export: false, data: false } }) });
  await expect(page.getByTestId('tab-ai')).toHaveCount(0);
  await expect(page.getByTestId('tab-doctor')).toHaveCount(0);
  await expect(page.getByTestId('target-select')).toBeVisible();
  await expect(page.getByTestId('target-select')).not.toContainText('Android app');
  await expect(page.getByTestId('new-windows-test')).toBeVisible();
  await expect(page.getByTestId('run-browser')).toHaveCount(0);
  await expect(page.getByTestId('test-retries')).toHaveCount(0);
  await expect(page.getByTestId('a11y-mode')).toBeVisible();
  await expect(page.getByTestId('data-rows')).toHaveCount(0);
  await page.getByTestId('add-step').click();
  await expect(page.getByTestId('add-snapshot')).toBeVisible();
  await expect(page.getByTestId('add-api')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByTestId('tab-code').click();
  await expect(page.getByTestId('code-format')).toHaveCount(0);
  await page.close();
});
