/**
 * The Grid page: how to connect, what the grid offers, and each session's
 * command log, screenshots and video, with a live session stopped from the UI.
 */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { startServer } from '../src/server/index.js';
import { findChromedriver } from '../src/grid/catalog.js';
import { ROOT, TMP, type Server } from './helpers.js';

let server: Server;
let base: string;
test.skip(!findChromedriver(), 'needs chromedriver');

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-ui-grid');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false });
  base = `http://localhost:${server.port}`;
});
test.afterAll(async () => { await server?.close(); });

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
async function wd(method: string, p: string, body?: unknown) {
  const r = await fetch(`${base}/wd/hub${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return (await r.json() as { value: any }).value;
}

test('grid page: connect snippet, sessions, command log with screenshots, video, stop a live session', async ({ page }) => {
  // A finished session that failed, with a screenshot and a video.
  const a = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'chrome', 'healwright:options': { name: 'Checkout smoke', build: 'nightly-42' } } } });
  const s1 = a.sessionId as string;
  await wd('POST', `/session/${s1}/url`, { url: `${base}/fixtures/login.html` });
  const u = (await wd('POST', `/session/${s1}/element`, { using: 'css selector', value: '#u' }))[ELEMENT];
  await wd('POST', `/session/${s1}/element/${u}/value`, { text: 'test-user' });
  await wd('POST', `/session/${s1}/element/nope/click`, {});
  await wd('POST', `/session/${s1}/execute/sync`, { script: 'healwright_executor: {"action":"annotate","arguments":{"data":"Cart had 2 items","level":"warn"}}', args: [] });
  await wd('POST', `/session/${s1}/execute/sync`, { script: 'healwright_executor: {"action":"setSessionStatus","arguments":{"status":"failed","reason":"Total was 0"}}', args: [] });
  await new Promise((r) => setTimeout(r, 800));
  await wd('DELETE', `/session/${s1}`);
  // One that is still running.
  const b = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'chromium', 'healwright:options': { name: 'Still running' } } } });
  const s2 = b.sessionId as string;
  await wd('POST', `/session/${s2}/url`, { url: `${base}/fixtures/index.html` });

  await page.setViewportSize({ width: 1500, height: 1000 });
  await page.goto(`${base}/#/grid`);
  await expect(page.getByTestId('grid-page')).toBeVisible();
  await expect(page.getByTestId('nav-grid').or(page.locator('nav button', { hasText: 'Grid' })).first()).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('grid-url')).toHaveText(`http://localhost:${server.port}/wd/hub`);
  await expect(page.getByTestId('grid-offer')).toContainText(/Chromium/);
  await page.getByTestId('grid-lang-java').click();
  await expect(page.getByTestId('grid-snippet')).toContainText('new RemoteWebDriver(new URL("http://localhost:');
  // The grid allows GRID_MAX_SESSIONS, else 2 per CPU core (at least 4): see src/grid/hub.ts.
  const maxSessions = Number(process.env.GRID_MAX_SESSIONS) || Math.max(4, 2 * os.cpus().length);
  await expect(page.getByTestId('grid-health')).toContainText(`1 of ${maxSessions} running`);

  const rows = page.getByTestId('grid-row');
  await expect(rows).toHaveCount(2);
  const failed = rows.filter({ hasText: 'Checkout smoke' });
  await expect(failed.getByTestId('grid-status')).toHaveText('failed');
  await expect(failed).toContainText('Total was 0');
  await expect(failed).toContainText('nightly-42');
  await failed.getByRole('button').first().click();
  const detail = failed.getByTestId('grid-detail');
  await expect(detail.getByTestId('grid-notes')).toContainText('Cart had 2 items');
  const cmds = detail.getByTestId('grid-command');
  await expect(cmds.first()).toContainText('Open URL');
  await expect(cmds.filter({ hasText: 'Type' })).toContainText('9 characters');
  await detail.getByLabel('Only failed').check();
  await expect(cmds).toHaveCount(1);
  await expect(cmds.first()).toContainText('Click');
  await detail.getByLabel('Only failed').uncheck();
  await cmds.filter({ hasText: 'Open URL' }).getByTestId('grid-shot-btn').click();
  await expect(detail.getByTestId('grid-shot').locator('img')).toBeVisible();
  expect(await detail.getByTestId('grid-shot').locator('img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(100);
  if (server.grid!.status().video) {
    await expect(detail.getByTestId('grid-video')).toBeVisible();
    await expect.poll(() => detail.getByTestId('grid-video').evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(0);
  }
  expect(page.url()).toContain(`#/grid?session=${s1}`);
  await page.screenshot({ path: path.join(ROOT, 'docs/screenshots/grid.png') });

  // Filters.
  await page.getByTestId('grid-filter').selectOption('active');
  await expect(rows).toHaveCount(1);
  const live = rows.first();
  await expect(live).toContainText('Still running');
  await expect(live.getByTestId('grid-status')).toHaveText('running');
  await live.getByRole('button').first().click();
  await expect(live.getByTestId('grid-detail')).toContainText('The video is ready when the session ends');
  await live.getByTestId('grid-stop').click();
  await expect(page.getByTestId('grid-empty')).toBeVisible();
  await page.getByTestId('grid-filter').selectOption('stopped');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().getByTestId('grid-status')).toHaveText('stopped');
  expect((await wd('GET', `/session/${s2}/title`)).error).toBe('invalid session id');
  await page.getByTestId('grid-filter').selectOption('all');
  await page.getByTestId('grid-build').fill('nightly-42');
  await expect(rows).toHaveCount(1);
});
