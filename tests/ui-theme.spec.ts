/** Day, night and automatic: the switch, what it remembers, and that every page can be read in both. */
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { startServer } from '../src/server/index.js';
import { FEATURES } from '../src/features/catalog.js';
import { seedDemoHistory } from '../scripts/demo-dashboard.js';
import { ROOT, TMP, type Server } from './helpers.js';

const AXE = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const PAGES = ['studio', 'start', 'dashboard', 'tests', 'planner', 'flows', 'data', 'environments', 'network', 'runs', 'scripts', 'agents', 'monitors', 'grid', 'ci', 'bugs', 'logs', 'readiness', 'exceptions', 'defects', 'ai', 'mcp', 'features', 'export', 'tour', 'simple', 'simple/new'];
let server: Server;
let base: string;

test.beforeAll(async () => {
  if (!existsSync(path.join(ROOT, 'web/dist/index.html'))) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const dataDir = path.join(TMP, 'data-ui-theme');
  rmSync(dataDir, { recursive: true, force: true });
  server = await startServer({ port: 0, dataDir, ai: null, rateLimit: false, scripts: { executor: 'local', tickMs: 0 } });
  base = `http://localhost:${server.port}`;
  const send = async (method: string, url: string, body: unknown) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`);
  };
  await send('PUT', '/api/workspaces/default/features', { features: Object.fromEntries(FEATURES.filter((f) => !f.always && !f.server).map((f) => [f.id, true])) });
  const t = JSON.parse(readFileSync(path.join(ROOT, 'examples/healwright-tests/search-and-add-to-cart.json'), 'utf8'));
  await send('POST', '/api/tests', { name: 'Search', workspaceId: 'default', actions: t.actions });
  await send('POST', '/api/workspaces/default/environments', { name: 'Staging', baseUrl: 'https://staging.example.com', variables: { USER: 'qa' } });
  await send('POST', '/api/workspaces/default/releases', { name: 'v2.4', targetDate: '2026-12-30' });
  seedDemoHistory(server.store, 'default');
});
test.afterAll(async () => { await server?.close(); });

test('automatic follows the computer, and a choice wins over it and is remembered', async ({ page }) => {
  const html = page.locator('html');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(base + '/#/tests');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('theme')).toHaveAccessibleName('Theme: Automatic');
  // The computer turns to day while the studio is open (and has finished loading: Chromium
  // drops the change event for a switch in the middle of the first load).
  await page.waitForLoadState('networkidle');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'light');

  await page.getByTestId('theme').click();
  await expect(page.getByTestId('theme-auto')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('theme-dark').click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('theme-menu')).toBeHidden();
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('theme')).toHaveAccessibleName('Theme: Night');

  await page.getByTestId('theme').click();
  // Black shadows vanish at night, so a floating menu gets a light edge.
  await expect(page.getByTestId('theme-menu')).toHaveCSS('box-shadow', /rgba\(255, 255, 255, 0\.12\)/);
  await page.getByTestId('theme-light').click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.getByTestId('theme').click();
  await page.getByTestId('theme-auto').click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
});

test('the theme is set before the page is drawn', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  // Without the app itself, only the small script in the page head has run.
  await page.route('**/assets/*.js', (r) => r.abort());
  await page.goto(base + '/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('a change in one tab reaches the others', async ({ page, context }) => {
  const other = await context.newPage();
  await Promise.all([page.goto(base + '/#/tests'), other.goto(base + '/#/runs')]);
  await page.getByTestId('theme').click();
  await page.getByTestId('theme-dark').click();
  await expect(other.locator('html')).toHaveAttribute('data-theme', 'dark');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`text on every page has enough contrast (${colorScheme})`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.goto(base + '/');
    await page.getByTestId('test-select').selectOption({ index: 1 });
    await page.getByTestId('step').first().waitFor();
    await page.evaluate(readFileSync(AXE, 'utf8'));
    const bad: string[] = [];
    let checked = 0;
    for (const p of PAGES) {
      await page.evaluate((x) => { location.hash = `/${x}`; }, p);
      if (p.startsWith('simple')) await page.getByTestId(p === 'simple' ? 'show-us' : 'record-url').waitFor(); // the simple view has no menu
      else await expect(page.getByTestId(p === 'dashboard' ? 'dashboard-btn' : `nav-${p}`)).toHaveAttribute('aria-current', 'page');
      await page.waitForLoadState('networkidle');
      const found = await page.evaluate(`axe.run(document, { runOnly: ['color-contrast'] }).then((r) => ({ passes: r.passes.flatMap((v) => v.nodes).length, bad: r.violations.flatMap((v) => v.nodes.map((n) => n.any[0].data.contrastRatio + ' ' + n.any[0].data.fgColor + ' on ' + n.any[0].data.bgColor + ' ' + n.html.slice(0, 160))) }))`) as { passes: number; bad: string[] };
      checked += found.passes;
      bad.push(...found.bad.map((f) => `${p}: ${f}`));
    }
    expect([...new Set(bad)]).toEqual([]);
    expect(checked).toBeGreaterThan(500);
  });
}
