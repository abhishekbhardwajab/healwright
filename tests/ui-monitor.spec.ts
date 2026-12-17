/**
 * The Monitors page: add a location (token shown once, agent comes online),
 * create a monitor with a repeat count and concurrency over that agent's
 * limit (the page says what will happen), run it from two locations at once,
 * and read the stats table and the chart.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { startServer } from '../src/server/index.js';
import { runAgent } from '../src/monitor/agent.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let base: string;
let browser: Browser;
const stop = new AbortController();

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-ui-monitor');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, grid: false, monitors: { tickMs: 0, startLeadMs: 300 } });
  base = `http://localhost:${server.port}`;
  browser = await chromium.launch();
});
test.afterAll(async () => { stop.abort(); await browser?.close(); await server?.close(); });

test('add a location, set how many times and how many at once, run from two places, read the numbers', async () => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await page.goto(`${base}/#/monitors`);
  await expect(page.getByTestId('monitors-empty')).toBeVisible();
  await expect(page.getByTestId('location-card')).toHaveCount(1);

  await page.getByTestId('add-location').click();
  await page.getByTestId('location-name').fill('Frankfurt');
  await page.getByTestId('location-region').fill('eu-central-1');
  await page.getByTestId('save-location').click();
  const token = await page.getByTestId('agent-token').inputValue();
  expect(token).toMatch(/^hwa_/);
  await page.getByRole('button', { name: 'Done' }).click();
  void runAgent({ server: base, token, signal: stop.signal, log: () => {}, pollMs: 2000, maxConcurrency: 2 });
  await expect(page.getByTestId('location-card').nth(1).getByTestId('location-state')).toHaveText('Online', { timeout: 20_000 });
  await expect(page.getByTestId('location-card').nth(1).getByTestId('location-capacity')).toContainText('Up to 2 at once');

  await page.getByTestId('new-monitor').click();
  await page.getByTestId('monitor-name').fill('Login page ping');
  await page.getByTestId('monitor-url').fill(`${base}/fixtures/login.html`);
  await page.getByTestId('monitor-iterations').fill('8');
  await page.getByTestId('monitor-concurrency').fill('4');
  await page.getByTestId('loc-Frankfurt').check();
  await expect(page.getByTestId('monitor-total')).toContainText('runs it 8 times, 4 at a time: 16 runs in total across 2 locations');
  await expect(page.getByTestId('monitor-capacity-notes')).toContainText('Frankfurt runs at most 2 at once');
  await page.getByTestId('monitor-iterations').fill('5000');
  await expect(page.getByTestId('monitor-capacity-notes')).toContainText('At most 1000 iterations');
  await page.getByTestId('monitor-iterations').fill('8');
  await page.getByTestId('monitor-finish-p95').fill('10000');
  await page.getByTestId('save-monitor').click();
  await expect(page.getByTestId('monitor-card')).toContainText('8× per location, 4 at a time');

  await page.getByTestId('run-monitor').click();
  const detail = page.getByTestId('monitor-run-detail');
  await expect(page.getByTestId('monitor-run-row').first().getByTestId('monitor-status')).toContainText('Passed', { timeout: 30_000 });
  const table = detail.getByTestId('monitor-stats-table');
  await expect(table).toContainText('Studio');
  await expect(table).toContainText('Frankfurt');
  await expect(table).toContainText('All locations');
  await expect(table).toContainText('16/16');
  await expect(detail).toContainText('Frankfurt ran 2 at a time (its limit).');
  await expect(detail.getByTestId('monitor-chart').locator('circle')).toHaveCount(16);
  await page.screenshot({ path: path.join(TMP, 'ui-monitor.png') });
});
