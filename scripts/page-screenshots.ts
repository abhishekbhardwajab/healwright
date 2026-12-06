/**
 * Screenshots of each studio page (Get started, Tests, Recorder, Runs,
 * Dashboard, Run in CI) for the README, from the example tests plus a month of
 * made-up run history. Uses its own throwaway data folder.
 *
 *   npm run demo:pages [out-dir]   # default docs/screenshots/pages
 */
import path from 'node:path';
import { readFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { startServer } from '../src/server/index.js';
import { seedDemoHistory } from './demo-dashboard.js';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(process.argv[2] ?? path.join(ROOT, 'docs/screenshots/pages'));
const DATA = path.join(ROOT, '.tmp', 'page-screenshots');
if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
rmSync(DATA, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const server = await startServer({ port: Number(process.env.PORT ?? 3210), dataDir: DATA, encryptAtRest: false, ai: null, rateLimit: false } as any);
const base = `http://localhost:${server.port}`;
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: Number(process.env.DSF ?? 2) });
page.on('pageerror', (e) => console.error('page error:', e.message));
await page.goto(base + '/#/start');
await page.getByTestId('start-page').waitFor();
for (const f of ['sign-in-and-see-the-dashboard.json', 'search-and-add-to-cart.json']) {
  const t = JSON.parse(readFileSync(path.join(ROOT, 'examples/healwright-tests', f), 'utf8').replaceAll('http://localhost:3000', base));
  await page.request.post(base + '/api/tests', { data: { name: t.name, workspaceId: 'default', actions: t.actions, variables: t.variables }, headers: { origin: base } });
}
seedDemoHistory(server.store, 'default');
process.env.TEST_PASSWORD = 's3cret!';
await page.goto(base + '/');
await page.getByTestId('test-select').selectOption({ index: 1 });
await page.getByTestId('step').first().waitFor();
await page.getByTestId('run').click();
await page.getByTestId('results').locator('span', { hasText: /^passed$/ }).first().waitFor({ timeout: 30000 });
await page.waitForTimeout(3000);
await page.screenshot({ path: `${OUT}/studio-results.png` });
await page.getByTestId('nav-tests').click();
await page.getByTestId('test-row').first().waitFor();
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/tests.png` });
await page.getByTestId('nav-runs').click();
await page.getByTestId('run-row').first().waitFor();
await page.getByTestId('run-row').filter({ hasText: 'FAILED' }).first().locator('button').first().click().catch(() => {});
await page.waitForTimeout(300);
await page.screenshot({ path: `${OUT}/runs.png` });
await page.getByTestId('dashboard-btn').click();
await page.getByTestId('kpi-runs-value').waitFor();
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/dashboard.png` });
await page.getByTestId('nav-ci').click();
await page.getByTestId('ci-snippet').waitFor();
await page.screenshot({ path: `${OUT}/ci.png` });
await page.getByTestId('nav-start').click();
await page.getByTestId('start-page').waitFor();
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/start.png` });
await b.close();
await server.close();
console.log(`Screenshots in ${path.relative(ROOT, OUT) || OUT}`);
process.exit(0);
